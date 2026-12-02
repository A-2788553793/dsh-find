/**
 * Host half of the `dsh-find` bundle.
 *
 * Exposes one same-origin HTTP route that performs a **purely local** full-text
 * search across every session log known to `ctx.sessionQuery`. No model call is
 * made, so a search never spends a token.
 *
 * Every hit carries a `channel`:
 *   - `thinking`     → the text lived in a reasoning block (the model's chain of thought)
 *   - `conversation` → the text lived in a user message, an assistant reply, or a tool result
 *
 * The Client half (`client.js`) owns the Ctrl+F palette and the jump-to-hit
 * behaviour; it talks to this route with `fetch`.
 */

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, posix, win32 } from 'node:path';
import { pipeline } from 'node:stream';
import { pathToFileURL } from 'node:url';

const ROUTE_PREFIX = '/dsh-find';

const DEFAULTS = {
  maxChars: 420,
  perSession: 3,
  total: 150,
  concurrency: 8,
  maxEvents: 400,
};

const SEARCHABLE_EVENT_TYPES = ['user/message', 'assistant/message', 'tool/result'];

/* ------------------------------------------------------------------ utils */

function normalizePath(value) {
  if (typeof value !== 'string' || value.length === 0) return '';
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function clampInt(raw, fallback, min, max) {
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function textMatcher(query) {
  const pattern = new RegExp(query.trim().toLowerCase().split(/\s+/u)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('\\s+'), 'gu');
  return (text) => {
    const folded = text.toLowerCase();
    let first = null;
    let occurrences = 0;
    for (const match of folded.matchAll(pattern)) {
      first ??= { start: match.index, end: match.index + match[0].length };
      occurrences += 1;
    }
    if (first === null) return null;
    const result = { ...first, occurrences };
    if (folded.length === text.length) return result;
    let original = 0;
    let lowered = 0;
    for (const character of text) {
      lowered += character.toLowerCase().length;
      if (first.start >= 0 && lowered > first.start) {
        result.start = original;
        first.start = -1;
      }
      if (lowered >= first.end) {
        result.end = original + character.length;
        break;
      }
      original += character.length;
    }
    return result;
  };
}

function paragraphBounds(text, index) {
  const before = text.lastIndexOf('\n\n', index);
  const after = text.indexOf('\n\n', index);
  return [before < 0 ? 0 : before + 2, after < 0 ? text.length : after];
}

/**
 * Cut the paragraph that contains the match. A paragraph that exceeds
 * `maxChars` keeps a window centred on the match, aligned to line breaks.
 */
function buildSnippet(text, matches, maxChars) {
  const match = matches(text);
  if (match === null) return null;
  const { start: index, end: matchEnd, occurrences } = match;
  if (matchEnd - index > maxChars) {
    return {
      snippet: text.slice(index, matchEnd).replace(/\s+/gu, ' '),
      offset: 0,
      clippedStart: index > 0,
      clippedEnd: matchEnd < text.length,
      occurrences,
      matchOffset: index,
    };
  }

  let [start, end] = paragraphBounds(text, index);
  end = Math.max(end, matchEnd);
  if (end - start > maxChars) {
    const half = Math.max(0, Math.floor((maxChars - (matchEnd - index)) / 2));
    start = Math.max(0, index - half);
    end = Math.min(text.length, start + maxChars);
    start = Math.max(0, end - maxChars);
    start = Math.min(start, index);
    const lineStart = text.lastIndexOf('\n', index);
    if (lineStart >= start && lineStart < index) start = lineStart + 1;
    const lineEnd = text.indexOf('\n', Math.min(text.length, end));
    if (lineEnd > index && lineEnd <= end + 200) end = Math.min(text.length, lineEnd);
  }

  return {
    snippet: text.slice(start, end),
    offset: index - start,
    clippedStart: start > 0,
    clippedEnd: end < text.length,
    occurrences,
    matchOffset: index,
  };
}

async function mapLimit(items, limit, run, signal) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = new Array(Math.max(1, Math.min(limit, items.length))).fill(null).map(async () => {
    while (!signal?.aborted) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await run(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

const searchPools = new WeakMap();

function pumpSearch(pool) {
  while (pool.active < DEFAULTS.concurrency && pool.queue.size > 0) {
    const job = pool.queue.values().next().value;
    pool.queue.delete(job);
    pool.active += 1;
    Promise.resolve().then(() => {
      job.signal?.throwIfAborted();
      return job.run();
    }).finally(() => {
      job.signal?.removeEventListener('abort', job.onAbort);
      // An aborted caller can finish early, but only settled I/O frees a slot.
      pool.active -= 1;
      pumpSearch(pool);
    }).then(job.resolve, job.reject);
  }
}

function searchCall(sessionQuery, run, signal) {
  signal?.throwIfAborted();
  let pool = searchPools.get(sessionQuery);
  if (pool === undefined) {
    pool = { active: 0, queue: new Set() };
    searchPools.set(sessionQuery, pool);
  }
  return new Promise((resolve, reject) => {
    const job = { run, signal, resolve, reject, onAbort: () => {
      pool.queue.delete(job);
      reject(signal.reason);
    } };
    signal?.addEventListener('abort', job.onAbort, { once: true });
    pool.queue.add(job);
    pumpSearch(pool);
  });
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(byteLength(text)),
  });
  res.end(text);
}

function byteLength(text) {
  return Buffer.byteLength(text);
}

/* --------------------------------------------------------------- settings */

/** The palette may either follow the host theme or pin itself to one theme. */
const THEME_VALUES = ['auto', 'dark', 'light'];
const DEFAULT_SETTINGS = { theme: 'auto' };
const FILTER_SPEAKERS = {
  text: ['user', 'assistant', 'tool', 'system'],
  media: ['user', 'assistant'],
  files: ['user', 'assistant'],
};

function isSettingsObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Normalize stored values and optionally merge a partial update into them. */
function normalizeFilters(value, base) {
  const next = {};
  for (const [tab, speakers] of Object.entries(FILTER_SPEAKERS)) {
    const filter = { hideArchived: true, speakers: Object.fromEntries(speakers.map((speaker) => [speaker, true])) };
    if (tab === 'files') filter.hideMedia = true;
    for (const source of [base, value]) {
      if (!isSettingsObject(source) || !Object.hasOwn(source, tab)) continue;
      const patch = source[tab];
      if (!isSettingsObject(patch)) continue;
      if (Object.hasOwn(patch, 'hideArchived') && typeof patch.hideArchived === 'boolean') filter.hideArchived = patch.hideArchived;
      if (tab === 'files' && Object.hasOwn(patch, 'hideMedia') && typeof patch.hideMedia === 'boolean') filter.hideMedia = patch.hideMedia;
      if (!isSettingsObject(patch.speakers)) continue;
      for (const speaker of speakers) {
        if (Object.hasOwn(patch.speakers, speaker) && typeof patch.speakers[speaker] === 'boolean') {
          filter.speakers[speaker] = patch.speakers[speaker];
        }
      }
    }
    next[tab] = filter;
  }
  return next;
}

function settingsDir() {
  return join(dshHome(), 'storages', 'dsh-find');
}

function settingsFile() {
  return join(settingsDir(), 'settings.json');
}

function normalizeTheme(value) {
  return THEME_VALUES.includes(value) ? value : 'auto';
}

function readSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    return {
      theme: normalizeTheme(isSettingsObject(parsed) ? parsed.theme : undefined),
      filters: normalizeFilters(isSettingsObject(parsed) ? parsed.filters : undefined),
    };
  } catch (err) {
    return { ...DEFAULT_SETTINGS, filters: normalizeFilters() };
  }
}

function writeSettings(patch) {
  const next = readSettings();
  if (isSettingsObject(patch)) {
    if (Object.hasOwn(patch, 'theme')) next.theme = normalizeTheme(patch.theme);
    next.filters = normalizeFilters(patch.filters, next.filters);
  }
  try {
    fs.mkdirSync(settingsDir(), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(next, null, 2) + '\n', 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Object.assign({ ok: false, reason: message }, readSettings());
  }
  return Object.assign({ ok: true }, next);
}

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new Error('body exceeds ' + limit + ' bytes'));
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim().length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

/* ----------------------------------------------------------------- blocks */

/**
 * Pull the searchable text blocks out of one session event.
 * A block is either the chain of thought (`reasoning`) or plain conversation
 * text (`text`) — tool call arguments are deliberately skipped.
 */
function extractBlocks(event) {
  const data = event === null || typeof event !== 'object' ? null : event.data;
  if (data === null || typeof data !== 'object') return [];

  const blocks = [];
  const push = (content, role, message) => {
    if (!Array.isArray(content)) return;
    for (const [contentIndex, block] of content.entries()) {
      if (block === null || typeof block !== 'object') continue;
      const text = typeof block.text === 'string' ? block.text : null;
      if (text === null || text.length === 0) continue;
      if (block.type === 'reasoning') {
        blocks.push({ channel: 'thinking', role, text, contentIndex, message });
      } else if (block.type === 'text') {
        blocks.push({ channel: 'conversation', role, text, contentIndex, message });
      }
    }
  };

  if (Array.isArray(data.content)) {
    /* user/message stores the message itself in `data` */
    push(data.content, data.role ?? null, data);
  }
  if (data.message !== null && typeof data.message === 'object') {
    /* assistant/message and tool/result store the message under `data.message` */
    push(data.message.content, data.message.role ?? null, data.message);
  }

  return blocks;
}

/**
 * Which side of the conversation a hit came from.
 * `user/message` carries system, plugin and scheduler injections too, so only
 * `source.kind === 'user'` counts as something the user actually typed.
 */
function speakerOf(eventType, data) {
  if (eventType === 'user/message') {
    const source = data !== null && typeof data === 'object' ? data.source : null;
    const kind = source !== null && typeof source === 'object' ? source.kind : null;
    if (typeof kind !== 'string' || kind.length === 0) return 'user';
    return kind === 'user' ? 'user' : 'system';
  }
  if (eventType === 'assistant/message') return 'assistant';
  if (eventType === 'tool/result') return 'tool';
  return null;
}

/** Only copy identities actually carried by this event/message; seq is not a UI key. */
function hitLocation(event, block, matchOffset) {
  const location = { contentIndex: block.contentIndex, matchOffset };
  const message = block.message;
  if (typeof message.id === 'string' && message.id.length > 0) location.messageId = message.id;
  if (event.type === 'assistant/message' || event.type === 'tool/result') {
    for (const field of ['turn', 'step']) {
      if (Number.isSafeInteger(event.data[field]) && event.data[field] >= 0) location[field] = event.data[field];
    }
  }
  if (event.type === 'tool/result') {
    const callId = typeof message.toolCallId === 'string' && message.toolCallId.length > 0
      ? message.toolCallId : message.source?.kind === 'tool' ? message.source.callId : undefined;
    if (typeof callId === 'string' && callId.length > 0) location.callId = callId;
  }
  return location;
}

/* ----------------------------------------------------------------- search */

function searchSessionEvents(record, events, matches, options) {
  const seen = new Set();
  const hits = [];
  const perChannel = { thinking: 0, conversation: 0 };
  for (const event of events) {
    if (hits.length >= options.maxEvents) break;
    if (event === null || typeof event !== 'object' || !SEARCHABLE_EVENT_TYPES.includes(event.type)) continue;
    const key = `${event.seq}:${event.type}`;
    if (seen.has(key)) continue;
    for (const block of extractBlocks(event)) {
      if (perChannel[block.channel] >= options.perSession) continue;
      const snippet = buildSnippet(block.text, matches, options.maxChars);
      if (snippet === null) continue;
      const { matchOffset, ...built } = snippet;
      seen.add(key);
      perChannel[block.channel] += 1;
      hits.push({
        seq: event.seq,
        type: event.type,
        role: block.role,
        speaker: speakerOf(event.type, event.data),
        channel: block.channel,
        location: hitLocation(event, block, matchOffset),
        ...built,
      });
    }
    if (perChannel.thinking >= options.perSession && perChannel.conversation >= options.perSession) break;
  }
  if (hits.length === 0) return null;
  let title = null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type !== 'session/title') continue;
    if (typeof events[index].data?.title === 'string') title = events[index].data.title;
    break;
  }
  return { record, hits, title };
}

async function runSearch(ctx, query, options, signal) {
  const lookup = sessionLookup(ctx);
  const { sessionQuery, workspaceByPath, archivedIds } = lookup;
  const startedAt = Date.now();
  const matches = textMatcher(query);

  signal?.throwIfAborted();
  const records = await sessionQuery.listSessions(signal);
  signal?.throwIfAborted();
  const targets = records.filter((record) => {
    const header = record.header;
    if (header === undefined || typeof header.id !== 'string') return false;
    if (header.origin === 'subagent') return false;
    return true;
  });

  const filters = [
    { kind: 'text', text: query },
    { kind: 'type', values: SEARCHABLE_EVENT_TYPES },
  ];

  const scanned = await mapLimit(targets, options.concurrency, async (record) => {
    let needsFallback = false;
    try {
      const entry = await searchCall(sessionQuery, async () => {
        let observation;
        try {
          const snapshot = typeof sessionQuery.observeSession === 'function'
            ? (observation = await sessionQuery.observeSession(record.header.id, { signal, projectionMode: 'none' }))
            : await sessionQuery.readSession(record.header.id);
          signal?.throwIfAborted();
          const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
          needsFallback = events.length === 0;
          return searchSessionEvents(record, events, matches, options);
        } finally {
          observation?.[Symbol.dispose]?.();
        }
      }, signal);
      if (!needsFallback) return entry;
    } catch (err) {
      if (signal?.aborted) return null;
      needsFallback = true;
    }
    if (needsFallback) {
      let documents;
      try {
        documents = await searchCall(sessionQuery, () => sessionQuery.filterEvents(record.header.id, filters), signal);
      } catch {
        return null;
      }
      if (signal?.aborted || !Array.isArray(documents)) return null;
      const hits = [];
      for (const document of documents) {
        if (typeof document.text !== 'string') continue;
        const snippet = buildSnippet(document.text, matches, options.maxChars);
        if (snippet === null) continue;
        const { matchOffset, ...built } = snippet;
        if (hits.length >= options.perSession) break;
        hits.push({
          seq: document.seq,
          type: document.type,
          role: null,
          speaker: speakerOf(document.type, null),
          channel: 'conversation',
          location: { matchOffset },
          ...built,
        });
      }
      if (hits.length === 0) return null;
      return { record, hits, occurrences: sumOccurrences(hits) };
    }
    return null;
  }, signal);
  signal?.throwIfAborted();

  const matched = scanned.filter((entry) => entry !== null);
  matched.sort((left, right) => compareSessionRecords(lookup, left.record, right.record));

  const flat = [];
  const retainedIds = new Set();
  const counts = { thinking: 0, conversation: 0 };
  let thinkingTruncated = false;
  let conversationTruncated = false;

  for (const entry of matched) {
    const header = entry.record.header;
    const workspace = workspaceByPath.get(normalizePath(header.cwd)) ?? null;
    for (const hit of entry.hits) {
      const channel = hit.channel === 'thinking' ? 'thinking' : 'conversation';
      if (counts[channel] >= options.total) {
        if (channel === 'thinking') thinkingTruncated = true;
        else conversationTruncated = true;
        continue;
      }
      counts[channel] += 1;
      if (entry.title === undefined) retainedIds.add(header.id);
      flat.push({
        sessionId: header.id,
        title: entry.title || null,
        workspaceId: workspace === null ? null : workspace.id,
        workspaceTitle: workspace === null ? null : workspace.title,
        workspacePath: workspace === null ? (header.cwd ?? null) : workspace.path,
        cwd: header.cwd ?? null,
        live: entry.record.live === true,
        archived: archivedIds.has(String(header.id)),
        createdAt: header.createdAt,
        ...hit,
      });
    }
  }

  signal?.throwIfAborted();
  if (retainedIds.size > 0) {
    try {
      const observations = await sessionQuery.readTitleSnapshots([...retainedIds], signal);
      signal?.throwIfAborted();
      const titles = new Map();
      for (const observation of observations) {
        if (observation.status === 'fulfilled' && observation.value.title !== undefined) {
          titles.set(observation.sessionId, observation.value.title.title);
        }
      }
      for (const hit of flat) {
        const title = titles.get(hit.sessionId);
        if (typeof title === 'string' && title.length > 0) hit.title = title;
      }
    } catch (err) {
      signal?.throwIfAborted();
      /* titles are a nicety; a failure here must not fail the search */
    }
  }

  return {
    query,
    tookMs: Date.now() - startedAt,
    sessionsScanned: targets.length,
    sessionsMatched: matched.length,
    counts,
    truncated: thinkingTruncated || conversationTruncated,
    truncatedChannels: {
      thinking: thinkingTruncated,
      conversation: conversationTruncated,
    },
    archivedHits: flat.reduce((total, hit) => (hit.archived === true ? total + 1 : total), 0),
    totalHits: flat.length,
    hits: flat,
  };
}

function sumOccurrences(hits) {
  let total = 0;
  for (const hit of hits) total += hit.occurrences ?? 0;
  return total;
}

/* ----------------------------------------------------------------- pending */

/**
 * What the command/tool registration actually achieved. Exposed on /health so a
 * silent no-op ("I typed the command and nothing happened") can be diagnosed
 * without restarting anything.
 */
const registrationStatus = { commands: [], commandErrors: [], tool: null, toolErrors: [], runs: [] };

/** Remember the last few command invocations, so a silent no-op is observable. */
function noteRun(name, args) {
  registrationStatus.runs.push({ name, args: String(args ?? '').slice(0, 80), at: new Date().toISOString() });
  if (registrationStatus.runs.length > 5) registrationStatus.runs.shift();
}

/**
 * The last `/find-text-ui` request. A command runs in the Host half, but the panel
 * lives in the page, so the two halves meet through a long-polled handshake:
 * the command publishes one request here, and every connected page picks it up.
 */
let pendingRequest = { seq: 0, query: null, at: 0 };
const pendingWaiters = new Set();

function publishFind(query) {
  pendingRequest = { seq: pendingRequest.seq + 1, query, at: Date.now() };
  for (const waiter of Array.from(pendingWaiters)) {
    try {
      waiter();
    } catch (err) {
      /* a broken waiter must not block the publish */
    }
  }
}

function waitForPending(since, timeoutMs, signal) {
  return new Promise((resolve) => {
    if (pendingRequest.seq > since) {
      resolve();
      return;
    }
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      pendingWaiters.delete(check);
      clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener('abort', settle);
      resolve();
    };
    const check = () => {
      if (pendingRequest.seq > since) settle();
    };
    pendingWaiters.add(check);
    const timer = setTimeout(settle, timeoutMs);
    if (signal !== undefined) signal.addEventListener('abort', settle, { once: true });
  });
}

/** A request older than this is not replayed to a freshly loaded page. */
const PENDING_FRESH_MS = 60_000;

function replyPending(res) {
  const fresh = Date.now() - pendingRequest.at < PENDING_FRESH_MS;
  sendJson(res, 200, {
    seq: pendingRequest.seq,
    query: fresh ? pendingRequest.query : null,
  });
}

function handleFindCommand(invocation) {
  noteRun('find-text-ui', invocation?.rawInput);
  const raw = String(invocation?.rawInput ?? '').trim();
  const stripped = raw.replace(/^\/?find-text-ui\b\s*/i, '').trim();
  const query = (stripped.length > 0 ? stripped : raw).slice(0, 200);
  if (query.length === 0) {
    return { kind: 'error', text: '用法：/find-text-ui <要查找的文字>' };
  }
  publishFind(query);
  return { kind: 'success', text: '正在打开查找窗口：' + query };
}

function registerFindCommand(ctx) {
  const attach = (scope, registry) => {
    if (registry === undefined || registry === null || typeof registry.register !== 'function') return;
    const register = () => {
      /* One command only: it hands the query to the page and the panel does the
         searching. Agents use the `find_text` tool when they want the text. */
      const disposers = [];
      disposers.push(
        registry.register({
          name: 'find-text-ui',
          description: '在本机全部工作区、全部对话中查找文本，并打开查找窗口',
          input: { hint: '要查找的文字（输入后按回车执行）' },
          handler: handleFindCommand,
        }),
      );
      registrationStatus.commands = ['find-text-ui'];
      return () => {
        for (const dispose of disposers) {
          if (typeof dispose === 'function') dispose();
        }
      };
    };
    try {
      if (typeof scope?.effect === 'function') {
        scope.effect(register, 'dsh-find: find-text-ui command');
      } else {
        register();
      }
    } catch (err) {
      registrationStatus.commandErrors.push(String(err?.message ?? err));
      console.warn('[dsh-find] failed to register the find-text-ui command', err);
    }
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], (sub) => {
      const registry = sub.commands ?? (typeof sub.get === 'function' ? sub.get('commands') : undefined);
      attach(sub, registry);
    });
    return;
  }

  attach(ctx, typeof ctx.get === 'function' ? ctx.get('commands') : ctx.commands);
}

/* ------------------------------------------------------------ text report */

/**
 * The search index is also useful without any UI: an agent tool and a slash
 * command both answer "where does this text appear?" as plain text, so a reply
 * can quote the result without a round trip through the panel.
 *
 * Reports are deliberately compact — a chat bubble has to stay readable — so
 * the snippet budget is smaller than the panel's default.
 */
const REPORT_DEFAULTS = { maxChars: 220, perSession: 2, total: 40 };

const SPEAKER_NAMES = { user: '用户', assistant: 'AI', tool: '工具', system: '系统' };
const CHANNEL_NAMES = { thinking: '思考', conversation: '对话' };

function flattenExcerpt(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function formatSeconds(tookMs) {
  return (Math.max(0, Number(tookMs) || 0) / 1000).toFixed(1);
}

function formatSearchReport(payload) {
  const hits = Array.isArray(payload?.hits) ? payload.hits : [];
  const query = String(payload?.query ?? '');
  const scanned = Number(payload?.sessionsScanned ?? 0);
  if (hits.length === 0) {
    return `没有找到「${query}」。扫描了 ${scanned} 个对话，用时 ${formatSeconds(payload?.tookMs)} 秒。`;
  }

  const sessions = new Set(hits.map((hit) => String(hit.sessionId))).size;
  const truncated =
    payload?.truncated === true ||
    payload?.truncatedChannels?.thinking === true ||
    payload?.truncatedChannels?.conversation === true;
  /* Keep the first line short: the command card shows the whole text on one
     shimmering line until it is expanded, so a long first line is unreadable. */
  const lines = [
    `找到 ${hits.length} 处「${query}」，涉及 ${sessions} 个对话。`,
    `扫描 ${scanned} 个对话，用时 ${formatSeconds(payload?.tookMs)} 秒${truncated ? '；结果已按上限截断' : ''}。`,
    '',
  ];

  /* Group by workspace, then by conversation, so the reader sees the same
     shape as the panel: workspace card → conversation → excerpt. */
  const groups = new Map();
  for (const hit of hits) {
    const workspace = hit.workspaceId ? 'id:' + hit.workspaceId
      : hit.workspacePath || hit.cwd ? 'path:' + normalizePath(hit.workspacePath || hit.cwd)
        : 'title:' + String(hit.workspaceTitle ?? '');
    if (!groups.has(workspace)) groups.set(workspace, new Map());
    const bySession = groups.get(workspace);
    const sessionId = String(hit.sessionId);
    if (!bySession.has(sessionId)) {
      bySession.set(sessionId, {
        title: String(hit.title ?? '无标题对话'),
        archived: hit.archived === true,
        hits: [],
      });
    }
    bySession.get(sessionId).hits.push(hit);
  }

  let index = 0;
  for (const bySession of groups.values()) {
    const firstHit = bySession.values().next().value.hits[0];
    const workspace = String(firstHit.workspaceTitle ?? '未归属工作区');
    const path = firstHit.workspacePath || firstHit.cwd;
    lines.push(`■ 工作区「${workspace}」${path ? '（' + path + '）' : ''}`);
    for (const session of bySession.values()) {
      const badge = session.archived ? '，已归档（界面里打不开）' : '';
      lines.push(`  · 对话「${session.title}」（${sumOccurrences(session.hits)} 处${badge}）`);
      for (const hit of session.hits) {
        index += 1;
        const channel = CHANNEL_NAMES[hit.channel] ?? '对话';
        const speaker = SPEAKER_NAMES[hit.speaker] ?? 'AI';
        const seq = hit.seq === undefined ? '' : `，seq ${hit.seq}`;
        const lead = hit.clippedStart === true ? '…' : '';
        const tail = hit.clippedEnd === true ? '…' : '';
        lines.push(`    ${index}) [${channel}·${speaker}${seq}] ${lead}${flattenExcerpt(hit.snippet)}${tail}`);
      }
    }
    lines.push('');
  }
  lines.push('要看上下文或点开命中位置，用 /find-text-ui 或 Ctrl+F 打开窗口。');
  return lines.join('\n');
}

function reportOptions(args) {
  return {
    ...DEFAULTS,
    maxChars: clampInt(args?.maxChars, REPORT_DEFAULTS.maxChars, 120, 2000),
    perSession: clampInt(args?.perSession, REPORT_DEFAULTS.perSession, 1, 12),
    total: clampInt(args?.total, REPORT_DEFAULTS.total, 1, 200),
  };
}

function findTextTool(ctx) {
  return {
    name: 'find_text',
    description: [
      'Search every workspace and every conversation on this machine for a piece of text, entirely',
      'locally (no network, no model calls, no token cost for the search itself). Use it whenever the',
      'user asks where something was said or written before — "查找/找一下 xxx", "哪次对话里提过 xxx",',
      '"我之前说过 xxx 吗", "which conversation mentioned xxx".',
      '',
      'It returns a grouped text report: workspace → conversation → each matching excerpt, with the',
      'channel (思考链 / 对话文本), the speaker (用户 / AI / 工具 / 系统), the log sequence number, and',
      'whether the conversation is archived. Quote that report back to the user; if they want to jump to',
      'the spot or preview images, tell them to open the panel with Ctrl+F or /find-text-ui.',
      '',
      'Searches both the reasoning (思考链) and the visible messages of every conversation, including',
      'tool output. Archived conversations are searched too and sorted last.',
    ].join('\n'),
    parameters: {
      query: {
        type: 'string',
        required: true,
        description: '要查找的文字，1–200 字符，区分大小写不敏感（内部按小写比较）。',
      },
      maxChars: {
        type: 'number',
        description: '每条命中片段最多保留多少字符（120–2000，默认 220）。',
      },
      perSession: {
        type: 'number',
        description: '每个对话每栏（思考链 / 对话文本）最多保留几条（1–12，默认 2）。',
      },
      total: {
        type: 'number',
        description: '总共最多返回多少条命中（1–200，默认 40）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: { type: 'string', description: 'Markdown 文本报告：按工作区、对话分组的命中片段。' },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: value.text }];
      },
    },
    timeoutMs: 120_000,
    isConcurrencySafe() {
      return true;
    },
    async execute(args, exec) {
      const query = String(args?.query ?? '').trim().slice(0, 200);
      if (query.length === 0) {
        return { text: '没有给出要查找的文字：请传入 query。' };
      }
      const payload = await runSearch(ctx, query, reportOptions(args), exec?.signal);
      return { text: formatSearchReport(payload) };
    },
  };
}

function registerFindTool(ctx) {
  const attach = (scope, registry) => {
    if (registry === undefined || registry === null || typeof registry.register !== 'function') return;
    const register = () => {
      const dispose = registry.register(findTextTool(ctx));
      registrationStatus.tool = 'find_text';
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    };
    try {
      if (typeof scope?.effect === 'function') {
        scope.effect(register, 'dsh-find: find-text tool');
      } else {
        register();
      }
    } catch (err) {
      registrationStatus.toolErrors.push(String(err?.message ?? err));
      console.warn('[dsh-find] failed to register the find-text tool', err);
    }
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (sub) => {
      attach(sub, sub.tools ?? (typeof sub.get === 'function' ? sub.get('tools') : undefined));
    });
    return;
  }

  attach(ctx, typeof ctx.get === 'function' ? ctx.get('tools') : ctx.tools);
}

/* ------------------------------------------------------------------ media */

/**
 * The media tab answers a different question than search: which pictures and
 * clips live in this conversation, and did the user supply them or did the
 * assistant produce them.
 *
 * Attachments arrive as `image` blocks that point at a content-addressed object
 * under `$DSH_HOME/attachments/v1/objects`. Videos never become blocks — they
 * only appear as local paths inside message text.
 */
const MEDIA_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
};

const MEDIA_DEFAULTS = { total: 400, concurrency: 6, maxBytes: 600 * 1024 * 1024 };
const ATTACHMENT_OBJECTS = ['attachments', 'v1', 'objects'];
const MEDIA_FILE_STAT = Symbol('media-file-stat');

/* A Windows absolute path ending in a media extension. Paths usually arrive
   markdown-escaped (`E:////dir////clip.mp4`), so separator runs collapse. The
   lookbehind rejects URL fragments such as `https:/host/a.png`, whose `s:` is
   not a drive letter. */
const MEDIA_PATH_RE =
  /(?<![A-Za-z0-9])(?:`([A-Za-z]:[\\/][^`\r\n\u0000-\u001f]+)`|"([A-Za-z]:[\\/][^"\r\n\u0000-\u001f]+)"|'([A-Za-z]:[\\/][^'\r\n\u0000-\u001f]+)'|\(([A-Za-z]:[\\/][^()\r\n\u0000-\u001f]+)\)|<([A-Za-z]:[\\/][^<>\r\n\u0000-\u001f]+)>|([A-Za-z]:[\\/][^\s"'`<>|?*()[\]{}\u0000-\u001f，。；：、（）【】《》]+))/gi;

function isVideoType(mediaType) {
  return typeof mediaType === 'string' && mediaType.startsWith('video/');
}

function cleanMediaPath(raw) {
  return win32.normalize(raw.replace(/[\\/]+/g, '/').replace(/[.,;:]+$/, '')).replace(/\\/g, '/');
}

function dshHome() {
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
  return join(os.homedir(), '.dsh');
}

function mediaFromAttachment(block) {
  const attachment = block === null || typeof block !== 'object' ? null : block.attachment;
  if (attachment === null || typeof attachment !== 'object') return null;
  const rawId = typeof attachment.attachmentId === 'string' ? attachment.attachmentId : '';
  const hex = (rawId.startsWith('sha256:') ? rawId.slice(7) : rawId).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) return null;
  const mediaType = typeof attachment.mediaType === 'string' ? attachment.mediaType : '';
  const name =
    typeof attachment.name === 'string' && attachment.name.length > 0 ? attachment.name : hex.slice(0, 12);
  return {
    id: 'att:' + hex,
    source: 'attachment',
    kind: isVideoType(mediaType) ? 'video' : 'image',
    name,
    mediaType,
    bytes: Number.isFinite(attachment.bytes) ? attachment.bytes : null,
    width: Number.isFinite(attachment.width) ? attachment.width : null,
    height: Number.isFinite(attachment.height) ? attachment.height : null,
    url: ROUTE_PREFIX + '/media/attachment?sha=' + hex,
  };
}

function mediaFromPath(raw) {
  const target = cleanMediaPath(raw);
  if (!/^[A-Za-z]:\//.test(target)) return null;
  const mediaType = MEDIA_TYPES[extname(target).toLowerCase()];
  if (mediaType === undefined) return null;
  const segments = target.split('/');
  return {
    id: 'file:' + target.toLowerCase(),
    source: 'file',
    kind: isVideoType(mediaType) ? 'video' : 'image',
    name: segments[segments.length - 1] ?? target,
    path: target,
    mediaType,
    width: null,
    height: null,
    url: ROUTE_PREFIX + '/media/file?path=' + encodeURIComponent(target),
  };
}

/* A path has the same identity in every session, but its attribution and
   position are session-local. Stat each identity once for this entire request. */
async function readMediaSizes(groups, limit, signal) {
  const paths = new Map();
  for (const items of groups) {
    for (const item of items.values()) {
      if (item.source === 'file' && !paths.has(item.id)) paths.set(item.id, item.path);
    }
  }
  const sizes = new Map();
  await mapLimit(Array.from(paths), limit, async ([id, target]) => {
    try {
      const stat = await fs.promises.stat(target);
      if (stat.isFile() && stat.size <= MEDIA_DEFAULTS.maxBytes) sizes.set(id, { bytes: stat.size, stamp: mediaFileStamp(stat) });
    } catch {
      /* A missing or inaccessible path does not make this session unreadable. */
    }
  }, signal);
  signal?.throwIfAborted();
  return sizes;
}

function availableMedia(items, sizes) {
  const result = [];
  for (const item of items.values()) {
    if (item.source !== 'file') result.push(item);
    else if (sizes.has(item.id)) {
      const checked = sizes.get(item.id);
      result.push({ ...item, bytes: checked.bytes, [MEDIA_FILE_STAT]: checked.stamp });
    }
  }
  return result;
}

/* The Client may only act on media it was actually shown, so every served item
   is remembered by id. Absolute paths never travel back from the browser — the
   reveal/delete routes resolve the id here instead. */
const MEDIA_INDEX_LIMIT = 20000;
const mediaIndex = new Map();

function mediaFileStamp(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs].join(':');
}

function knownMedia(id) {
  const entry = mediaIndex.get(id);
  if (entry !== undefined) {
    mediaIndex.delete(id);
    mediaIndex.set(id, entry);
  }
  return entry;
}

function rememberMedia(item) {
  if (item === null || typeof item !== 'object' || typeof item.id !== 'string') return;
  let entry;
  if (item.source === 'attachment') {
    entry = { source: 'attachment', hex: item.id.slice(4), kind: item.kind };
  } else if (item.source === 'file' && typeof item.path === 'string') {
    entry = { source: 'file', path: item.path, kind: item.kind, stamp: item[MEDIA_FILE_STAT] };
  } else return;
  // Browsing again renews a registration; an id alone never recreates one.
  mediaIndex.delete(item.id);
  mediaIndex.set(item.id, entry);
  while (mediaIndex.size > MEDIA_INDEX_LIMIT) {
    const oldest = mediaIndex.keys().next().value;
    mediaIndex.delete(oldest);
    forgetThumbnail(oldest);
  }
}

function revealInExplorer(target, select) {
  const args = select ? [`/select,${target}`] : [target];
  const child = spawn('explorer.exe', args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {
    /* Explorer is missing or refused; nothing else to do. */
  });
  child.unref();
  return child;
}

function explorerTarget(target) {
  return pathToFileURL(target).href
    .replace(/(?:%[89A-F][0-9A-F])+/gi, (escaped) => decodeURIComponent(escaped))
    .replaceAll(',', '%2C')
    .replaceAll('=', '%3D');
}

async function revealCheckedFile(target, select) {
  const stat = await fs.promises.stat(target);
  if (!stat.isFile()) throw Object.assign(new Error('not-found'), { code: 'ENOENT' });
  const child = revealInExplorer(explorerTarget(select ? target : dirname(target)), select);
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
}

async function moveMediaToRecovery(target) {
  const trashRoot = join(dirname(target), '.dsh-find-trash');
  await fs.promises.mkdir(trashRoot, { recursive: true });
  const rootStat = await fs.promises.lstat(trashRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('unsafe-recovery-directory');
  const directory = join(trashRoot, randomUUID());
  await fs.promises.mkdir(directory);
  const destination = join(directory, basename(target));
  const manifest = join(directory, 'restore.json');
  await fs.promises.writeFile(manifest, JSON.stringify({ originalPath: target, movedAt: new Date().toISOString(), name: basename(target) }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  await fs.promises.rename(target, destination);
  return destination;
}

function contentBlocksOf(event) {
  const data = event === null || typeof event !== 'object' ? null : event.data;
  if (data === null || typeof data !== 'object') return null;
  if (Array.isArray(data.content)) return data.content;
  const message = data.message;
  if (message !== null && typeof message === 'object' && Array.isArray(message.content)) {
    return message.content;
  }
  return null;
}

async function runMedia(ctx, options, signal) {
  const startedAt = Date.now();
  const lookup = sessionLookup(ctx);
  const { sessionQuery, workspaceByPath, archivedIds } = lookup;

  const records = await sessionQuery.listSessions(signal);
  const targets = records.filter((record) => {
    const header = record.header;
    if (header === undefined || typeof header.id !== 'string') return false;
    if (header.origin === 'subagent') return false;
    return true;
  });

  const scanned = await mapLimit(targets, options.concurrency, async (record) => {
    let snapshot;
    try {
      snapshot = await sessionQuery.readSession(record.header.id);
    } catch {
      return null;
    }
    if (signal?.aborted) return null;
    const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
    const candidates = collectMediaFromEvents(events);
    return candidates.size === 0 ? null : { record, candidates };
  }, signal);
  const candidates = scanned.filter((entry) => entry !== null);
  const sizes = await readMediaSizes(candidates.map((entry) => entry.candidates), options.concurrency, signal);
  const matched = [];
  for (const { record, candidates: media } of candidates) {
    const items = availableMedia(media, sizes);
    if (items.length > 0) matched.push({ record, items });
  }

  const titles = await readTitles(sessionQuery, matched.map((entry) => entry.record.header.id), signal);
  signal?.throwIfAborted();
  for (const entry of matched) {
    const title = titles.get(entry.record.header.id);
    if (typeof title === 'string' && title.length > 0) entry.title = title;
  }

  matched.sort((left, right) => compareSessionRecords(lookup, left.record, right.record));

  const items = [];
  for (const entry of matched) {
    const header = entry.record.header;
    const workspace = workspaceByPath.get(normalizePath(header.cwd)) ?? null;
    for (const item of entry.items) {
      items.push({
        sessionId: header.id,
        title: entry.title ?? null,
        workspaceId: workspace === null ? null : workspace.id,
        workspaceTitle: workspace === null ? null : workspace.title,
        workspacePath: workspace === null ? (header.cwd ?? null) : workspace.path,
        cwd: header.cwd ?? null,
        live: entry.record.live === true,
        archived: archivedIds.has(String(header.id)),
        createdAt: header.createdAt,
        ...item,
      });
    }
  }

  const kept = items.slice(0, options.total);
  for (const item of kept) rememberMedia(item);

  return {
    tookMs: Date.now() - startedAt,
    sessionsScanned: targets.length,
    sessionsMatched: matched.length,
    total: kept.length,
    truncated: items.length > kept.length,
    counts: {
      user: kept.reduce((total, item) => (item.speaker === 'user' ? total + 1 : total), 0),
      assistant: kept.reduce((total, item) => (item.speaker === 'assistant' ? total + 1 : total), 0),
      image: kept.reduce((total, item) => (item.kind === 'image' ? total + 1 : total), 0),
      video: kept.reduce((total, item) => (item.kind === 'video' ? total + 1 : total), 0),
    },
    items: kept,
  };
}

/* --- per-session media ---------------------------------------------------- */

function compareSessionRecords({ archivedIds, workspaceByPath, workspaceOrder }, left, right) {
  const archived = Number(archivedIds.has(String(left.header.id))) - Number(archivedIds.has(String(right.header.id)));
  if (archived !== 0) return archived;
  const leftWorkspace = workspaceByPath.get(normalizePath(left.header.cwd));
  const rightWorkspace = workspaceByPath.get(normalizePath(right.header.cwd));
  const order = (workspaceOrder.get(leftWorkspace?.id) ?? Number.MAX_SAFE_INTEGER)
    - (workspaceOrder.get(rightWorkspace?.id) ?? Number.MAX_SAFE_INTEGER);
  return order || (right.header.createdAt ?? 0) - (left.header.createdAt ?? 0);
}

/** Shared lookups every media entry point needs. */
function sessionLookup(ctx) {
  const sessionQuery = ctx.get('sessionQuery');
  const registry = ctx.get('workspaceRegistry');
  if (sessionQuery === undefined || sessionQuery === null) {
    throw new Error('sessionQuery service is unavailable');
  }
  const workspaces = (() => {
    try {
      return registry === undefined || registry === null ? [] : registry.list();
    } catch (err) {
      return [];
    }
  })();
  const workspaceByPath = new Map();
  const workspaceOrder = new Map();
  workspaces.forEach((workspace, index) => {
    const key = normalizePath(workspace.path);
    if (key.length > 0) workspaceByPath.set(key, workspace);
    workspaceOrder.set(workspace.id, index);
  });
  const archivedIds = (() => {
    try {
      const ids = registry?.archivedSessionIds;
      if (ids === undefined || ids === null) return new Set();
      return new Set(Array.from(ids, (id) => String(id)));
    } catch (err) {
      return new Set();
    }
  })();
  return { sessionQuery, registry, workspaces, workspaceByPath, workspaceOrder, archivedIds };
}

function collectMediaFromEvents(events) {
  const items = new Map();
  const add = (item, speaker, event) => {
    if (item === null) return;
    const existing = items.get(item.id);
    if (existing === undefined) items.set(item.id, { ...item, speaker, seq: event.seq, type: event.type });
    else if (speaker === 'user') existing.speaker = 'user';
  };

  for (const event of events) {
    if (event === null || typeof event !== 'object') continue;
    if (!SEARCHABLE_EVENT_TYPES.includes(event.type)) continue;
    const blocks = contentBlocksOf(event);
    if (blocks === null) continue;
    const speaker = speakerOf(event.type, event.data) === 'user' ? 'user' : 'assistant';

    for (const block of blocks) {
      if (block === null || typeof block !== 'object') continue;
      if (block.type === 'image') {
        add(mediaFromAttachment(block), speaker, event);
      } else if (block.type === 'text' && typeof block.text === 'string') {
        /* Tool results, like user and assistant messages, may contain paths. */
        for (const match of block.text.matchAll(MEDIA_PATH_RE)) add(mediaFromPath(match.slice(1).find((raw) => raw !== undefined)), speaker, event);
      }
    }
  }
  return items;
}

async function readTitles(sessionQuery, sessionIds, signal) {
  const titles = new Map();
  try {
    const observations = await sessionQuery.readTitleSnapshots(sessionIds, signal);
    for (const observation of observations) {
      if (observation.status === 'fulfilled' && observation.value.title !== undefined) {
        titles.set(observation.sessionId, observation.value.title.title);
      }
    }
  } catch (err) {
    /* titles are a nicety */
  }
  return titles;
}

/**
 * The lazy media page opens with a plain outline — workspaces, then their
 * conversations. Title snapshots may read logs; media and file extraction is
 * deferred until the corresponding conversation is expanded.
 */
async function buildMediaTree(ctx, signal) {
  const { sessionQuery, workspaces, workspaceByPath, workspaceOrder, archivedIds } = sessionLookup(ctx);
  const startedAt = Date.now();
  const records = await sessionQuery.listSessions(signal);
  const targets = records.filter((record) => {
    const header = record.header;
    if (header === undefined || typeof header.id !== 'string') return false;
    if (header.origin === 'subagent') return false;
    return true;
  });

  const titles = await readTitles(sessionQuery, targets.map((record) => record.header.id), signal);

  const groups = new Map();
  for (const workspace of workspaces) {
    groups.set(workspace.id, {
      workspaceId: workspace.id,
      workspaceTitle: workspace.title,
      workspacePath: workspace.path,
      order: workspaceOrder.get(workspace.id) ?? Number.MAX_SAFE_INTEGER,
      sessions: [],
    });
  }

  for (const record of targets) {
    const header = record.header;
    const workspace = workspaceByPath.get(normalizePath(header.cwd)) ?? null;
    const key = workspace === null ? '__unowned__' : workspace.id;
    let group = groups.get(key);
    if (group === undefined) {
      group = { workspaceId: null, workspaceTitle: null, workspacePath: null, order: Number.MAX_SAFE_INTEGER, sessions: [] };
      groups.set(key, group);
    }
    group.sessions.push({
      sessionId: header.id,
      title: titles.get(header.id) ?? null,
      archived: archivedIds.has(String(header.id)),
      live: record.live === true,
      createdAt: header.createdAt ?? 0,
      cwd: header.cwd ?? null,
    });
  }

  const ordered = Array.from(groups.values())
    .filter((group) => group.sessions.length > 0)
    .sort((left, right) => left.order - right.order);

  for (const group of ordered) {
    group.sessions.sort((left, right) => {
      if (left.archived !== right.archived) return left.archived ? 1 : -1;
      return (right.createdAt ?? 0) - (left.createdAt ?? 0);
    });
  }

  return {
    tookMs: Date.now() - startedAt,
    sessions: targets.length,
    workspaces: ordered.map((group) => ({
      workspaceId: group.workspaceId,
      workspaceTitle: group.workspaceTitle,
      workspacePath: group.workspacePath,
      total: group.sessions.length,
      sessions: group.sessions,
    })),
  };
}

/* ---------------------------------------------------------------- file tree */

const FILES_PER_SESSION = 1000;
const FILE_INDEX_LIMIT = 20000;
const fileIndex = new Map();
const FILE_MEDIA_EXTENSIONS = new Map([
  ...Object.entries(MEDIA_TYPES).map(([ext, mime]) => [ext, mime.split('/')[0]]),
  ...'.apng .avif .heic .heif .ico .jfif .jxl .tif .tiff .svg .svgz .dng .cr2 .nef .arw .psd'
    .split(' ').map((ext) => [ext, 'image']),
  ...'.3gp .3g2 .asf .flv .mpeg .mpg .mts .m2ts .ogv .rm .rmvb .vob .wmv'
    .split(' ').map((ext) => [ext, 'video']),
]);

function fileKind(name, mediaType) {
  if (typeof mediaType === 'string') {
    if (mediaType.startsWith('image/')) return 'image';
    if (mediaType.startsWith('video/')) return 'video';
  }
  return FILE_MEDIA_EXTENSIONS.get(extname(name).toLowerCase()) ?? 'file';
}

function fileFromPath(raw) {
  if (typeof raw !== 'string' || !raw.trim() || /[\x00-\x1f]/.test(raw)) return null;
  const windows = /^[a-z]:[\\/]/i.test(raw);
  if (!windows && (!posix.isAbsolute(raw) || raw.startsWith('//'))) return null;
  const pathApi = windows ? win32 : posix;
  const path = pathApi.normalize(raw);
  const name = pathApi.basename(path);
  if (!name || /[\\/]$/.test(path)) return null;
  return { key: 'path:' + (windows ? path.toLowerCase() : path), name, kind: fileKind(name),
    target: windows && !/[<>:"|?*]/.test(path.slice(2)) ? { path, select: true } : null };
}

function fileFromAttachment(block, attachments) {
  if (block?.type !== 'image' && block?.type !== 'file') return null;
  const attachment = block.attachment;
  if (typeof attachment?.attachmentId !== 'string') return null;
  const hex = attachment.attachmentId.replace(/^sha256:/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) return null;
  const image = block.type === 'image';
  const name = typeof attachment.name === 'string' ? win32.basename(attachment.name) || hex : hex;
  const locator = image ? 'imageHostPath' : 'fileHostPath';
  let path;
  if (typeof attachments?.[locator] === 'function') {
    try { path = attachments[locator](attachment); } catch { /* Invalid durable reference */ }
  } else if (image) {
    path = join(dshHome(), ...ATTACHMENT_OBJECTS, hex.slice(0, 2), hex);
  } else if (name === attachment.name && name !== '.' && name !== '..' && !/[<>:"|?*\x00-\x1f]/.test(name)) {
    path = join(dshHome(), 'attachments', 'v1', 'files', hex.slice(0, 2), hex, name);
  }
  // Generic attachments have a separate named storage alias for each filename.
  const key = image ? 'image:' + hex : 'file:' + hex + ':' + name;
  return { key, name, kind: image ? 'image' : fileKind(name, attachment.mediaType),
    target: typeof path === 'string' && /^[a-z]:[\\/]/i.test(path) ? { path, select: false } : null };
}

const FILE_OUTPUT_TOOLS = new Set(['write', 'draw_image', 'video_storyboard', 'video_zoom', 'video_subtitles']);

function collectConversationFiles(events, attachments) {
  const files = new Map();
  const outputCalls = new Map();
  const put = (item, speaker) => {
    if (!item) return;
    const previous = files.get(item.key);
    if (previous?.speaker === 'user') return;
    files.set(item.key, { ...item, speaker });
  };
  const putAttachments = (blocks, speaker) => {
    if (Array.isArray(blocks)) for (const block of blocks) put(fileFromAttachment(block, attachments), speaker);
  };
  const putToolOutputs = (name, meta, blocks) => {
    if (!FILE_OUTPUT_TOOLS.has(name)) return;
    if ((name === 'write' && meta?.operation === 'create') || name === 'draw_image') {
      const result = fileFromPath(meta?.path);
      if (result) {
        put(result, 'assistant');
        if (name === 'draw_image') return; // The committed image preview is the same output.
      }
    }
    putAttachments(blocks, 'assistant');
  };
  for (const event of events) {
    const data = event?.data;
    if (!data) continue;
    switch (event.type) {
      case 'user/message':
        if (speakerOf(event.type, data) === 'user') putAttachments(contentBlocksOf(event), 'user');
        break;
      case 'assistant/message':
        putAttachments(contentBlocksOf(event), 'assistant');
        break;
      case 'deliverables/presented':
        if (Array.isArray(data.files)) {
          for (const file of data.files) put(fileFromPath(file?.path), 'assistant');
        }
        break;
      case 'tool/call':
        if (FILE_OUTPUT_TOOLS.has(data.name) && typeof data.callId === 'string') outputCalls.set(data.callId, data.name);
        break;
      case 'tool/result': {
        const callId = data.message?.toolCallId;
        const name = outputCalls.get(callId);
        outputCalls.delete(callId);
        if (!data.message || data.message.isError || data.error) break;
        putToolOutputs(name, data.meta, contentBlocksOf(event));
        break;
      }
      case 'tool/ptc-dispatch':
        if (data.isError !== false || data.error) break;
        putToolOutputs(data.name, data.meta, data.content);
        break;
    }
  }
  return files;
}

async function runFilesSession(ctx, sessionId, signal) {
  const { sessionQuery } = sessionLookup(ctx);
  const snapshot = await sessionQuery.readSession(sessionId);
  signal.throwIfAborted();
  if (!Array.isArray(snapshot?.events) || snapshot.session?.origin === 'subagent') {
    throw new Error('Conversation unavailable');
  }
  const files = collectConversationFiles(snapshot.events, ctx.get('attachments'));
  const ordered = Array.from(files.values()).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const items = ordered.slice(0, FILES_PER_SESSION).map((item) => {
    const id = createHash('sha256').update(JSON.stringify([sessionId, item.key])).digest('hex');
    const canReveal = item.target !== null && process.platform === 'win32';
    if (canReveal) {
      fileIndex.delete(id);
      fileIndex.set(id, item.target);
    }
    return { id, name: item.name, kind: item.kind, speaker: item.speaker, canReveal };
  });
  while (fileIndex.size > FILE_INDEX_LIMIT) fileIndex.delete(fileIndex.keys().next().value);
  return { items, truncated: ordered.length > items.length };
}

async function serveFilesReveal(res, id) {
  const entry = fileIndex.get(id);
  if (!entry) return sendJson(res, 404, { error: 'unknown-file' });
  if (process.platform !== 'win32') return sendJson(res, 501, { error: 'unavailable' });
  let stat;
  try {
    stat = await fs.promises.stat(entry.path);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return sendJson(res, 404, { error: 'not-found' });
    return sendJson(res, 500, { error: 'reveal-failed' });
  }
  if (!stat.isFile()) return sendJson(res, 404, { error: 'not-found' });
  try {
    // Explorer parses commas and equals separately, even within one argv element.
    // Keep non-ASCII characters literal, as the native DSH path opener does.
    const target = explorerTarget(entry.select ? entry.path : dirname(entry.path));
    const child = revealInExplorer(target, entry.select);
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    return sendJson(res, 200, { ok: true });
  } catch {
    return sendJson(res, 500, { error: 'reveal-failed' });
  }
}

/** Reads exactly one conversation; this is what a click on it triggers. */
async function runMediaSession(ctx, sessionId, signal) {
  const { sessionQuery, workspaceByPath, archivedIds } = sessionLookup(ctx);
  const startedAt = Date.now();

  let snapshot;
  try {
    snapshot = await sessionQuery.readSession(sessionId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error('session unreadable: ' + message);
  }
  const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
  const header = snapshot?.session ?? { id: sessionId };
  signal?.throwIfAborted();
  const candidates = collectMediaFromEvents(events);
  const sizes = await readMediaSizes([candidates], MEDIA_DEFAULTS.concurrency, signal);
  const items = availableMedia(candidates, sizes);

  const workspace = workspaceByPath.get(normalizePath(header.cwd)) ?? null;
  const titles = await readTitles(sessionQuery, [sessionId], signal);
  signal?.throwIfAborted();
  const enriched = items.map((item) => ({
    sessionId: header.id ?? sessionId,
    title: titles.get(sessionId) ?? null,
    workspaceId: workspace === null ? null : workspace.id,
    workspaceTitle: workspace === null ? null : workspace.title,
    workspacePath: workspace === null ? (header.cwd ?? null) : workspace.path,
    cwd: header.cwd ?? null,
    live: false,
    archived: archivedIds.has(String(sessionId)),
    createdAt: header.createdAt ?? 0,
    ...item,
  }));
  for (const item of enriched) rememberMedia(item);

  return {
    tookMs: Date.now() - startedAt,
    sessionId,
    title: titles.get(sessionId) ?? null,
    archived: archivedIds.has(String(sessionId)),
    total: enriched.length,
    counts: {
      user: enriched.reduce((total, item) => (item.speaker === 'user' ? total + 1 : total), 0),
      assistant: enriched.reduce((total, item) => (item.speaker === 'assistant' ? total + 1 : total), 0),
      image: enriched.reduce((total, item) => (item.kind === 'image' ? total + 1 : total), 0),
      video: enriched.reduce((total, item) => (item.kind === 'video' ? total + 1 : total), 0),
    },
    items: enriched,
  };
}

async function sniffImageType(target) {
  try {
    const handle = await fs.promises.open(target, 'r');
    try {
      const head = Buffer.alloc(12);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      if (bytesRead >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
        return 'image/png';
      }
      if (bytesRead >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
      if (bytesRead >= 12 && head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') {
        return 'image/webp';
      }
      if (bytesRead >= 3 && head.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
      if (bytesRead >= 2 && head[0] === 0x42 && head[1] === 0x4d) return 'image/bmp';
    } finally {
      await handle.close();
    }
  } catch {
    /* An unreadable signature falls back to binary. */
  }
  return 'application/octet-stream';
}

/* undefined = send the full representation; null = unsupported bytes range. */
function mediaByteRange(header, size) {
  if (header === undefined) return undefined;
  if (typeof header !== 'string') return null;
  const value = header.trim();
  if (!/^bytes\s*=/i.test(value)) return undefined;
  const match = /^bytes=([0-9]*)-([0-9]*)$/i.exec(value);
  if (match === null || size === 0) return null;
  const [, first, last] = match;
  if (first === '') {
    const suffix = Number(last);
    return suffix > 0 ? { start: Math.max(0, size - suffix), end: size - 1 } : null;
  }
  const start = Number(first);
  const end = last === '' ? size - 1 : Math.min(Number(last), size - 1);
  return start < size && end >= start ? { start, end } : null;
}

async function streamFile(res, req, target, mediaType) {
  let stat;
  try {
    stat = await fs.promises.stat(target);
  } catch {
    if (!res.destroyed) sendJson(res, 404, { error: 'not-found' });
    return;
  }
  if (res.destroyed) return;
  if (!stat.isFile()) {
    sendJson(res, 404, { error: 'not-found' });
    return;
  }
  const size = stat.size;
  if (size > MEDIA_DEFAULTS.maxBytes) {
    sendJson(res, 413, { error: 'too-large', max: MEDIA_DEFAULTS.maxBytes });
    return;
  }
  const method = (req.method ?? 'GET').toUpperCase();
  // This route supplies no validators that could match If-Range.
  const range = method === 'GET' && req.headers?.['if-range'] === undefined
    ? mediaByteRange(req.headers?.range, size) : undefined;
  if (range === null) {
    res.writeHead(416, {
      'accept-ranges': 'bytes',
      'content-range': 'bytes */' + size,
      'content-length': '0',
      'cache-control': 'no-store',
    });
    res.end();
    return;
  }
  const type = mediaType ?? await sniffImageType(target);
  if (res.destroyed) return;
  const headers = {
    'content-type': type,
    'content-length': String(range === undefined ? size : range.end - range.start + 1),
    'cache-control': 'private, max-age=600',
    'accept-ranges': 'bytes',
    'x-content-type-options': 'nosniff',
  };
  if (range !== undefined) headers['content-range'] = 'bytes ' + range.start + '-' + range.end + '/' + size;
  res.writeHead(range === undefined ? 200 : 206, headers);
  if (method === 'HEAD') {
    res.end();
    return;
  }
  // pipeline destroys the source on a premature ServerResponse close.
  pipeline(fs.createReadStream(target, range), res, () => {});
}

function serveAttachment(res, req) {
  const hex = (readParams(req).get('sha') ?? '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    sendJson(res, 400, { error: 'bad-id' });
    return;
  }
  const entry = knownMedia('att:' + hex);
  if (entry?.source !== 'attachment') return sendJson(res, 404, { error: 'unknown-media' });
  return streamFile(res, req, thumbnailTarget(entry));
}

function serveMediaFile(res, req) {
  const target = readParams(req).get('path') ?? '';
  const mediaType = MEDIA_TYPES[extname(target).toLowerCase()];
  if (mediaType === undefined) {
    sendJson(res, 415, { error: 'unsupported-media' });
    return;
  }
  const entry = knownMedia('file:' + cleanMediaPath(target).toLowerCase());
  if (entry?.source !== 'file') return sendJson(res, 404, { error: 'unknown-media' });
  return streamFile(res, req, entry.path, MEDIA_TYPES[extname(entry.path).toLowerCase()]);
}

/* -------------------------------------------------------------- thumbnails */

const THUMBNAIL = {
  edge: 320,
  sourceBytes: 24 * 1024 * 1024,
  sourcePixels: 16 * 1024 * 1024,
  outputBytes: 512 * 1024,
  cacheBytes: 16 * 1024 * 1024,
  cacheItems: 256,
  concurrency: 2,
  queueItems: 24,
  waitersPerItem: 32,
  queueMs: 5000,
  decodeMs: 5000,
};
const thumbnailCache = new Map();
let thumbnailCacheBytes = 0;
const thumbnailPending = new Map();
const thumbnailQueue = [];
let thumbnailActive = 0;

class ThumbnailError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

function thumbnailTarget(entry) {
  if (entry.source === 'file') return entry.path;
  return join(dshHome(), ...ATTACHMENT_OBJECTS, entry.hex.slice(0, 2), entry.hex);
}

function forgetThumbnail(id) {
  const cached = thumbnailCache.get(id);
  if (cached !== undefined) thumbnailCacheBytes -= cached.bytes.length;
  thumbnailCache.delete(id);
}

function thumbnailStamp(stat) {
  // Nanosecond timestamps + file identity detect path reuse, not just a new size.
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(':');
}

async function thumbnailStat(target) {
  const stat = await fs.promises.lstat(target, { bigint: true }).catch(() => null);
  if (!stat?.isFile()) throw new ThumbnailError(404, 'not-found');
  if (stat.size > THUMBNAIL.sourceBytes) throw new ThumbnailError(413, 'thumbnail-source-too-large');
  return stat;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);

function thumbnailInput(head) {
  // Pick a fixed, single-format demuxer and native decoder from bytes, not user text.
  if (head.subarray(0, 8).equals(PNG_SIGNATURE)) return ['png_pipe', 'png'];
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return ['jpeg_pipe', 'mjpeg'];
  if (head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') {
    return head.toString('ascii', 12, 16) === 'VP8X' && (head[20] & 2) !== 0
      ? ['webp_anim', 'webp_anim'] : ['webp_pipe', 'webp'];
  }
  if (['GIF87a', 'GIF89a'].includes(head.toString('ascii', 0, 6))) return ['gif', 'gif'];
  if (head[0] === 0x42 && head[1] === 0x4d) return ['bmp_pipe', 'bmp'];
  throw new ThumbnailError(415, 'unsupported-image');
}

async function thumbnailFfmpeg(signal) {
  const binary = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [join(dshHome(), 'tools', 'ffmpeg', 'bin'),
    ...(process.env.PATH ?? '').split(delimiter).map((dir) => dir.replace(/^"(.*)"$/, '$1'))];
  // Never search the working directory implicitly (Windows also does this for spawn).
  for (const dir of candidates) {
    if (!isAbsolute(dir)) continue;
    const target = join(dir, binary);
    signal.throwIfAborted();
    try {
      await fs.promises.access(target, fs.constants.X_OK);
      if ((await fs.promises.stat(target)).isFile()) return target;
    } catch { /* try the next explicit directory */ }
  }
  throw new ThumbnailError(503, 'thumbnail-decoder-unavailable');
}

async function decodeThumbnail(handle, size, [format, codec], signal) {
  const executable = await thumbnailFfmpeg(signal);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const ratio = `min(1,${THUMBNAIL.edge}/max(iw,ih))`;
    const child = spawn(executable, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-xerror',
      '-max_alloc', '134217728', '-filter_threads', '1', '-threads', '1',
      '-max_pixels', String(THUMBNAIL.sourcePixels),
      '-protocol_whitelist', 'pipe', '-codec_whitelist', codec,
      '-f', format, '-i', 'pipe:0', '-map', '0:v:0',
      '-vf', `scale=w='max(1,floor(iw*${ratio}))':h='max(1,floor(ih*${ratio}))',setsar=1,format=rgba`,
      '-frames:v', '1', '-threads', '1', '-c:v', 'png',
      '-protocol_whitelist', 'pipe', '-f', 'image2pipe', 'pipe:1',
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks = [];
    let written = 0;
    let failure;
    const stop = (error) => {
      failure ??= error;
      child.kill('SIGKILL');
    };
    child.on('error', () => { failure ??= new ThumbnailError(503, 'thumbnail-decoder-unavailable'); });
    const timer = setTimeout(() => stop(new ThumbnailError(504, 'thumbnail-timeout')), THUMBNAIL.decodeMs);
    child.stdout.on('error', () => stop(new ThumbnailError(422, 'thumbnail-decode-failed')));
    child.stdout.on('data', (chunk) => {
      written += chunk.length;
      if (written > THUMBNAIL.outputBytes) stop(new ThumbnailError(422, 'thumbnail-output-too-large'));
      else chunks.push(chunk);
    });
    // Stream at most the checked size (even if the file grows during decoding).
    const source = handle.createReadStream({ start: 0, end: size - 1 });
    const piped = new Promise((done) => pipeline(source, child.stdin, (err) => {
      // A first-frame-only decode can close its input before EOF. Other read
      // errors kill the child; an early close alone is not enough for success.
      if (err && !['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(err.code)) {
        stop(new ThumbnailError(422, 'thumbnail-decode-failed'));
      }
      done();
    }));
    child.once('close', async (code) => {
      clearTimeout(timer);
      await piped;
      if (failure !== undefined) return reject(failure);
      if (code !== 0 || written === 0) {
        return reject(new ThumbnailError(422, 'thumbnail-decode-failed'));
      }
      resolve(Buffer.concat(chunks, written));
    });
  });
}

async function loadThumbnail(id, target, signal) {
  const initial = await thumbnailStat(target).catch((err) => {
    forgetThumbnail(id);
    throw err;
  });
  signal.throwIfAborted();
  const stamp = thumbnailStamp(initial);
  const cached = thumbnailCache.get(id);
  forgetThumbnail(id);
  if (cached?.target === target && cached.stamp === stamp) {
    thumbnailCache.set(id, cached);
    thumbnailCacheBytes += cached.bytes.length;
    return cached.bytes;
  }
  if (initial.size === 0n) throw new ThumbnailError(415, 'unsupported-image');
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  const handle = await fs.promises.open(target, flags).catch(() => null);
  if (handle === null) throw new ThumbnailError(404, 'not-found');
  let bytes;
  try {
    signal.throwIfAborted();
    const current = await handle.stat({ bigint: true });
    if (!current.isFile() || thumbnailStamp(current) !== stamp) throw new ThumbnailError(409, 'thumbnail-source-changed');
    const head = Buffer.alloc(21);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    signal.throwIfAborted();
    bytes = await decodeThumbnail(handle, Number(current.size), thumbnailInput(head.subarray(0, bytesRead)), signal);
  } finally {
    await handle.close();
  }
  signal.throwIfAborted();
  const final = await thumbnailStat(target);
  signal.throwIfAborted();
  if (thumbnailStamp(final) !== stamp) throw new ThumbnailError(409, 'thumbnail-source-changed');
  forgetThumbnail(id);
  thumbnailCache.set(id, { target, stamp, bytes });
  thumbnailCacheBytes += bytes.length;
  while (thumbnailCache.size > THUMBNAIL.cacheItems || thumbnailCacheBytes > THUMBNAIL.cacheBytes) {
    forgetThumbnail(thumbnailCache.keys().next().value);
  }
  return bytes;
}

function finishThumbnail(pending, error, bytes) {
  // A timed-out active job can finish after another request for the same key.
  if (thumbnailPending.get(pending.key) !== pending) return;
  thumbnailPending.delete(pending.key);
  for (const reply of pending.waiters) reply(error, bytes);
  pending.waiters.clear();
}

function removeQueuedThumbnail(pending) {
  const job = pending.queued;
  clearTimeout(job.timer);
  thumbnailQueue.splice(thumbnailQueue.indexOf(job), 1);
  pending.queued = null;
}

function pumpThumbnails() {
  while (thumbnailActive < THUMBNAIL.concurrency && thumbnailQueue.length > 0) {
    const job = thumbnailQueue.shift();
    const { pending } = job;
    pending.queued = null;
    clearTimeout(job.timer);
    thumbnailActive += 1;
    const controller = new AbortController();
    // If filesystem I/O stalls, answer on time but retain the slot until it
    // actually drains. A stalled drive cannot create unlimited active work.
    const timeout = setTimeout(() => {
      const error = new ThumbnailError(504, 'thumbnail-timeout');
      controller.abort(error);
      finishThumbnail(pending, error);
    }, THUMBNAIL.decodeMs + 1000);
    loadThumbnail(job.id, job.target, controller.signal).then(
      (bytes) => finishThumbnail(pending, undefined, bytes),
      (error) => finishThumbnail(pending, error),
    ).finally(() => {
      clearTimeout(timeout);
      thumbnailActive -= 1;
      pumpThumbnails();
    });
  }
}

async function requestThumbnail(id, target, signal) {
  signal.throwIfAborted();
  const key = JSON.stringify([id, target]);
  let pending = thumbnailPending.get(key);
  if (pending === undefined) {
    if (thumbnailQueue.length >= THUMBNAIL.queueItems) throw new ThumbnailError(503, 'thumbnail-busy');
    pending = { key, queued: null, waiters: new Set() };
    const job = { id, target, pending, timer: setTimeout(() => {
      removeQueuedThumbnail(pending);
      finishThumbnail(pending, new ThumbnailError(503, 'thumbnail-busy'));
    }, THUMBNAIL.queueMs) };
    pending.queued = job;
    thumbnailPending.set(key, pending);
    thumbnailQueue.push(job);
  }
  if (pending.waiters.size >= THUMBNAIL.waitersPerItem) throw new ThumbnailError(503, 'thumbnail-busy');
  const promise = new Promise((resolve, reject) => {
    const reply = (error, bytes) => {
      signal.removeEventListener('abort', onAbort);
      if (error === undefined) resolve(bytes);
      else reject(error);
    };
    const onAbort = () => {
      pending.waiters.delete(reply);
      reply(signal.reason);
      // A shared job still serves other requests. Let running work drain even
      // if none remain; only a job still in the queue is safe to remove here.
      if (pending.waiters.size === 0 && pending.queued !== null) {
        removeQueuedThumbnail(pending);
        finishThumbnail(pending, signal.reason);
      }
    };
    pending.waiters.add(reply);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  pumpThumbnails();
  return promise;
}

async function serveMediaThumbnail(res, req, params) {
  if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
    res.setHeader('allow', 'GET');
    return sendJson(res, 405, { error: 'method-not-allowed' });
  }
  const id = params.get('id');
  if (!id || params.getAll('id').length !== 1 || params.has('path')) return sendJson(res, 400, { error: 'bad-id' });
  const entry = knownMedia(id);
  if (entry === undefined) return sendJson(res, 404, { error: 'unknown-media' });
  if (entry.kind !== 'image') return sendJson(res, 415, { error: 'unsupported-image' });
  const target = thumbnailTarget(entry);
  if (res.destroyed) return;
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once('close', onClose);
  try {
    const bytes = await requestThumbnail(id, target, controller.signal);
    if (res.destroyed) return;
    const latest = knownMedia(id);
    if (latest?.kind !== 'image' || thumbnailTarget(latest) !== target) {
      return sendJson(res, 404, { error: 'unknown-media' });
    }
    res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': String(bytes.length),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(bytes);
  } catch (err) {
    if (res.destroyed) return;
    const known = err instanceof ThumbnailError;
    sendJson(res, known ? err.status : 422, { error: known ? err.message : 'thumbnail-decode-failed' });
  } finally {
    res.off('close', onClose);
  }
}

async function serveMediaReveal(res, req) {
  const id = readParams(req).get('id') ?? '';
  const entry = knownMedia(id);
  if (entry === undefined) {
    sendJson(res, 404, { error: 'unknown-media' });
    return;
  }
  if (process.platform !== 'win32') return sendJson(res, 501, { error: 'unavailable' });
  try {
    await revealCheckedFile(thumbnailTarget(entry), entry.source === 'file');
    sendJson(res, 200, { ok: true, id });
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return sendJson(res, 404, { error: 'not-found' });
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, 500, { error: 'reveal-failed', message });
  }
}

async function serveMediaDelete(res, req) {
  if ((req.method ?? 'GET').toUpperCase() !== 'POST') {
    sendJson(res, 405, { error: 'method-not-allowed' });
    return;
  }
  const id = readParams(req).get('id') ?? '';
  const entry = knownMedia(id);
  if (entry === undefined) {
    sendJson(res, 404, { error: 'unknown-media' });
    return;
  }
  /* An attachment is part of the session log itself: removing it would leave a
     conversation whose images can never render again. */
  if (entry.source === 'attachment') {
    sendJson(res, 403, { error: 'attachment-protected' });
    return;
  }
  if (process.platform !== 'win32') return sendJson(res, 501, { error: 'unavailable' });
  try {
    const stat = await fs.promises.lstat(entry.path);
    if (!stat.isFile()) return sendJson(res, 409, { error: 'media-changed' });
    if (entry.stamp === undefined || mediaFileStamp(stat) !== entry.stamp) return sendJson(res, 409, { error: 'media-changed' });
    const trashPath = await moveMediaToRecovery(entry.path);
    mediaIndex.delete(id);
    forgetThumbnail(id);
    return sendJson(res, 200, { ok: true, id, trashPath });
  } catch (err) {
    const code = err !== null && typeof err === 'object' ? err.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      mediaIndex.delete(id);
      forgetThumbnail(id);
      sendJson(res, 404, { error: 'not-found' });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, 500, { error: 'delete-failed', message });
    return;
  }
}

/* ------------------------------------------------------------------- route */

function readParams(req) {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    return url.searchParams;
  } catch (err) {
    return new URLSearchParams();
  }
}

async function handleRequest(ctx, req, res) {
  let connection;
  try { connection = typeof ctx.get === 'function' ? ctx.get('connection') : ctx.connection; } catch {}
  if (typeof connection?.requestRejection !== 'function') return sendJson(res, 503, { error: 'authentication-unavailable' });
  let rejection;
  try { rejection = connection.requestRejection(req); } catch { return sendJson(res, 503, { error: 'authentication-unavailable' }); }
  if (rejection !== undefined) return sendJson(res, rejection === 401 ? 401 : 403, { error: rejection === 401 ? 'unauthorized' : 'forbidden' });
  const params = readParams(req);
  const path = (req.url ?? '').split('?')[0];
  const action = path.slice(ROUTE_PREFIX.length);
  const allowed = action === '/settings' ? ['GET', 'POST']
    : ['/media/reveal', '/media/delete', '/files/reveal'].includes(action) ? ['POST']
      : ['/media/file', '/media/attachment'].includes(action) ? ['GET', 'HEAD'] : ['GET'];
  if (!allowed.includes((req.method ?? 'GET').toUpperCase())) {
    res.setHeader('allow', allowed.join(', '));
    return sendJson(res, 405, { error: 'method-not-allowed' });
  }

  if (path === `${ROUTE_PREFIX}/health`) {
    sendJson(res, 200, {
      ok: true,
      route: ROUTE_PREFIX,
      version: 8,
      settings: readSettings(),
      commands: registrationStatus.commands,
      commandErrors: registrationStatus.commandErrors,
      tool: registrationStatus.tool,
      toolErrors: registrationStatus.toolErrors,
      runs: registrationStatus.runs,
    });
    return;
  }

  if (path === `${ROUTE_PREFIX}/settings`) {
    if ((req.method ?? 'GET').toUpperCase() === 'POST') {
      if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers?.['content-type'] ?? '')) return sendJson(res, 415, { error: 'unsupported-content-type' });
      readJsonBody(req, 8192)
        .then((body) => {
          const result = writeSettings(body);
          sendJson(res, result.ok === false ? 500 : 200, result);
        })
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          sendJson(res, 400, { ok: false, error: 'bad-body', reason: message });
        });
      return;
    }
    /* saved: false means the file has never been written, which lets a client
       tell "explicitly set to auto" apart from "nothing stored yet". */
    sendJson(res, 200, Object.assign({ ok: true, saved: fs.existsSync(settingsFile()) }, readSettings()));
    return;
  }

  if (path === `${ROUTE_PREFIX}/media`) {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      const payload = await runMedia(
        ctx,
        { total: clampInt(params.get('total'), MEDIA_DEFAULTS.total, 1, 2000), concurrency: MEDIA_DEFAULTS.concurrency },
        controller.signal,
      );
      if (!controller.signal.aborted && !res.destroyed) sendJson(res, 200, payload);
    } catch (err) {
      if (controller.signal.aborted || res.destroyed) return;
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: 'media-failed', message });
    }
    return;
  }

  const filesRoute = path.startsWith(`${ROUTE_PREFIX}/files/`) ? path.slice(ROUTE_PREFIX.length + 7) : '';
  if (filesRoute === 'tree' || filesRoute === 'session' || filesRoute === 'reveal') {
    const method = filesRoute === 'reveal' ? 'POST' : 'GET';
    if ((req.method ?? 'GET').toUpperCase() !== method) {
      sendJson(res, 405, { error: 'method-not-allowed' });
      return;
    }
    const id = params.get('id') ?? '';
    if (filesRoute === 'reveal') {
      if (req.headers?.['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') {
        sendJson(res, 403, { error: 'unavailable' });
        return;
      }
      if (!/^[0-9a-f]{64}$/.test(id)) {
        sendJson(res, 404, { error: 'unknown-file' });
        return;
      }
      await serveFilesReveal(res, id);
      return;
    }
    if (filesRoute === 'session' && !id) {
      sendJson(res, 400, { error: 'bad-id' });
      return;
    }
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      const payload = filesRoute === 'tree' ? await buildMediaTree(ctx, controller.signal)
        : await runFilesSession(ctx, id, controller.signal);
      if (!controller.signal.aborted) sendJson(res, 200, payload);
    } catch {
      if (!controller.signal.aborted) sendJson(res, 500, { error: 'files-' + filesRoute + '-failed' });
    }
    return;
  }

  if (path === `${ROUTE_PREFIX}/media/tree`) {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      sendJson(res, 200, await buildMediaTree(ctx, controller.signal));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: 'media-tree-failed', message });
    }
    return;
  }

  if (path === `${ROUTE_PREFIX}/media/session`) {
    const sessionId = params.get('id') ?? '';
    if (sessionId.length === 0) {
      sendJson(res, 400, { error: 'bad-id' });
      return;
    }
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      const payload = await runMediaSession(ctx, sessionId, controller.signal);
      if (!controller.signal.aborted && !res.destroyed) sendJson(res, 200, payload);
    } catch (err) {
      if (controller.signal.aborted || res.destroyed) return;
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: 'media-session-failed', message });
    }
    return;
  }

  if (path === `${ROUTE_PREFIX}/media/attachment`) {
    return serveAttachment(res, req);
  }

  if (path === `${ROUTE_PREFIX}/media/file`) {
    return serveMediaFile(res, req);
  }

  if (path === `${ROUTE_PREFIX}/media/thumbnail`) {
    return serveMediaThumbnail(res, req, params);
  }

  if (path === `${ROUTE_PREFIX}/media/reveal`) {
    await serveMediaReveal(res, req);
    return;
  }

  if (path === `${ROUTE_PREFIX}/media/delete`) {
    await serveMediaDelete(res, req);
    return;
  }

  if (path === `${ROUTE_PREFIX}/pending`) {
    const since = clampInt(params.get('since'), 0, 0, 1_000_000_000);
    if (pendingRequest.seq > since) {
      replyPending(res);
      return;
    }
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    await waitForPending(since, 20_000, controller.signal);
    if (res.writableEnded || res.destroyed) return;
    replyPending(res);
    return;
  }

  if (path !== `${ROUTE_PREFIX}/search`) {
    sendJson(res, 404, { error: 'not-found', path });
    return;
  }

  if (res.destroyed) return;
  const rawQuery = (params.get('q') ?? '').trim();
  if (rawQuery.length === 0) {
    sendJson(res, 200, emptyPayload());
    return;
  }
  if (rawQuery.length > 200) {
    sendJson(res, 400, { error: 'query-too-long', max: 200 });
    return;
  }

  const options = {
    maxChars: clampInt(params.get('maxChars'), DEFAULTS.maxChars, 120, 2000),
    perSession: clampInt(params.get('perSession'), DEFAULTS.perSession, 1, 12),
    total: clampInt(params.get('total'), DEFAULTS.total, 1, 400),
    concurrency: DEFAULTS.concurrency,
    maxEvents: DEFAULTS.maxEvents,
  };

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once('close', onClose);

  try {
    const payload = await runSearch(ctx, rawQuery, options, controller.signal);
    if (!controller.signal.aborted && !res.destroyed) sendJson(res, 200, payload);
  } catch (err) {
    if (controller.signal.aborted || res.destroyed) return;
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, 500, { error: 'search-failed', message });
  } finally {
    res.off('close', onClose);
  }
}

function emptyPayload() {
  return {
    query: '',
    tookMs: 0,
    sessionsScanned: 0,
    sessionsMatched: 0,
    counts: { thinking: 0, conversation: 0 },
    truncated: false,
    truncatedChannels: { thinking: false, conversation: false },
    totalHits: 0,
    hits: [],
  };
}

/* ------------------------------------------------------------------- apply */

export function apply(ctx) {
  try {
    registerFindCommand(ctx);
  } catch (err) {
    console.warn('[dsh-find] command registration failed', err);
  }

  try {
    registerFindTool(ctx);
  } catch (err) {
    console.warn('[dsh-find] tool registration failed', err);
  }

  const route = {
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: (req, res) => {
      handleRequest(ctx, req, res).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        try {
          sendJson(res, 500, { error: 'handler-crashed', message });
        } catch (nested) {
          /* the socket is already gone */
        }
      });
    },
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (sub) => {
      const server = sub.webServer;
      if (server === undefined || server === null) return;
      try {
        if (typeof sub.effect === 'function') {
          sub.effect(() => {
            const dispose = server.register(route);
            return () => {
              if (typeof dispose === 'function') dispose();
            };
          }, 'dsh-find: search route');
        } else {
          server.register(route);
        }
      } catch (err) {
        console.warn('[dsh-find] failed to register the search route', err);
      }
    });
    return;
  }

  if (ctx.webServer !== undefined && ctx.webServer !== null) {
    ctx.webServer.register(route);
  }
}
