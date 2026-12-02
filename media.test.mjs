import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { apply } from './index.js';

const prefix = '/dsh-find/media';
const project = 'E:/media-fixture';
const file = (name) => project + '/' + name;
const hex = 'a'.repeat(64);
const text = (...paths) => ({ type: 'text', text: paths.join(' ') });
const image = (name) => ({ type: 'image', attachment: {
  attachmentId: 'sha256:' + hex, mediaType: 'image/png', name, bytes: 4, width: 2, height: 2,
} });
const assistant = (seq, ...content) => ({ type: 'assistant/message', seq, data: { message: { content } } });
const user = (seq, ...content) => ({ type: 'user/message', seq, data: { source: { kind: 'user' }, content } });
const session = (id, createdAt, events, cwd = project, origin) => ({
  header: { id, cwd, createdAt, origin }, live: false, events,
});

async function mount(t, sessions = []) {
  let route;
  const reads = [];
  const titleReads = [];
  const services = {
    connection: { requestRejection: () => undefined },
    sessionQuery: {
      listSessions: async () => sessions.map(({ header, live }) => ({ header, live })),
      readSession: async (id) => {
        reads.push(id);
        const entry = sessions.find(({ header }) => header.id === id);
        if (!entry?.events) throw new Error('unreadable fixture');
        return { session: entry.header, events: entry.events };
      },
      readTitleSnapshots: async (ids) => {
        titleReads.push(ids);
        return ids.map((sessionId) => ({ status: 'fulfilled', sessionId, value: { title: { title: 'Title ' + sessionId } } }));
      },
    },
    workspaceRegistry: {
      archivedSessionIds: ['archived'],
      list: () => [{ id: 'project', title: 'Project', path: project }],
    },
  };
  apply({ get: (key) => services[key], webServer: { register: (value) => { route = value; } } });
  assert.equal(route.path, '/dsh-find');
  const server = createServer(route.handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const url = 'http://127.0.0.1:' + server.address().port;
  const request = (path = '', headers, method = 'GET') => new Promise((resolve, reject) => {
    httpRequest(url + prefix + path, { headers, method, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    }).on('error', reject).end();
  });
  return { url, request, reads, titleReads, server };
}

async function json(request, path) {
  const { status, body } = await request(path);
  assert.equal(status, 200);
  return JSON.parse(body);
}

test('aggregate stat pool deduplicates across sessions and keeps session and item order', { timeout: 5000 }, async (t) => {
  const shared = file('shared.mp4');
  const missing = file('missing.png');
  const restricted = file('restricted.png');
  const directory = file('directory.png');
  const oversized = file('oversized.mp4');
  const clips = Array.from({ length: 12 }, (_, i) => file('clip-' + i + '.mp4'));
  const { request, reads, titleReads } = await mount(t, [
    session('old', 1, [assistant(1, text(shared, ...clips.slice(0, 6), missing, directory))]),
    session('archived', 9, [user(3, text(shared))]),
    session('other-workspace', 8, [assistant(2, text(shared))], 'E:/other-fixture'),
    session('new', 2, [
      assistant(10, text('E:////media-fixture////shared.mp4'), image('original.png'), text(...clips.slice(6), shared, oversized)),
      user(11, image('alias.png'), text(shared, shared, missing, restricted)),
    ]),
    session('empty', 3, [assistant(1, text(missing, restricted, directory, oversized))]),
    session('unreadable', 4, null),
    session('subagent', 5, [assistant(1, text(file('subagent.mp4')))], project, 'subagent'),
  ]);
  const calls = new Map();
  const completed = [];
  let active = 0;
  let peak = 0;
  let releaseShared;
  const waitForLaterCompletion = new Promise((resolve) => { releaseShared = resolve; });
  const syncStat = t.mock.method(fs, 'statSync', () => { throw new Error('unexpected synchronous stat'); });
  t.mock.method(fs.promises, 'stat', async (path) => {
    calls.set(path, (calls.get(path) ?? 0) + 1);
    peak = Math.max(peak, ++active);
    try {
      if (path === shared) await waitForLaterCompletion;
      else await setImmediate();
      if (path === missing || path === restricted) throw Object.assign(new Error('unavailable'), {
        code: path === missing ? 'ENOENT' : 'EACCES',
      });
      return { isFile: () => path !== directory, size: path === oversized ? 600 * 1024 * 1024 + 1 : 17 };
    } finally {
      --active;
      completed.push(path);
      if (path === clips[0]) releaseShared();
    }
  });
  const payload = await json(request);
  assert.equal(syncStat.mock.callCount(), 0);
  assert.equal(peak, 6);
  assert.ok(completed.indexOf(clips[0]) < completed.indexOf(shared));
  assert.deepEqual([...calls].sort(), [shared, missing, restricted, directory, oversized, ...clips]
    .map((path) => [path, 1]).sort());
  assert.equal(payload.sessionsScanned, 6);
  assert.equal(payload.sessionsMatched, 4);
  assert.equal(payload.truncated, false);
  assert.deepEqual(payload.counts, { user: 3, assistant: 14, image: 1, video: 16 });
  assert.deepEqual(reads, ['old', 'archived', 'other-workspace', 'new', 'empty', 'unreadable']);
  assert.deepEqual(titleReads, [['old', 'archived', 'other-workspace', 'new']]);
  assert.deepEqual(payload.items.map(({ sessionId, id }) => [sessionId, id]), [
    ['new', 'file:' + shared.toLowerCase()], ['new', 'att:' + hex], ...clips.slice(6).map((path) => ['new', 'file:' + path.toLowerCase()]),
    ['old', 'file:' + shared.toLowerCase()], ...clips.slice(0, 6).map((path) => ['old', 'file:' + path.toLowerCase()]),
    ['other-workspace', 'file:' + shared.toLowerCase()], ['archived', 'file:' + shared.toLowerCase()],
  ]);
  const [first, attachment] = payload.items;
  assert.deepEqual([first.path, first.speaker, first.seq, first.type, first.bytes, first.title, first.url],
    [shared, 'user', 10, 'assistant/message', 17, 'Title new', prefix + '/file?path=' + encodeURIComponent(shared)]);
  assert.deepEqual([attachment.name, attachment.speaker, attachment.seq, attachment.bytes], ['original.png', 'user', 10, 4]);
  assert.equal(payload.items.find(({ sessionId }) => sessionId === 'old').speaker, 'assistant');
  assert.equal(payload.items.at(-1).archived, true);

  const limited = await json(request, '?total=1');
  assert.deepEqual(limited.items, [first]);
  assert.equal(limited.sessionsMatched, 4);
  assert.equal(limited.truncated, true);
  assert.ok([...calls.values()].every((count) => count === 2), 'each request checks availability anew');
});

test('session media stats each unique path once and retains first mentions and missing-file rules', { timeout: 5000 }, async (t) => {
  const zero = file('zero.mp4');
  const missing = file('gone.gif');
  const { request, reads } = await mount(t, [session('one', 1, [
    assistant(12, text(zero, missing, zero), image('first.png')),
    user(13, text(missing, zero), image('later.png')),
  ])]);
  const stat = t.mock.method(fs.promises, 'stat', async (path) => {
    if (path === missing) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return { isFile: () => true, size: 0 };
  });
  const payload = await json(request, '/session?id=one');
  assert.deepEqual(reads, ['one']);
  assert.deepEqual(stat.mock.calls.map(({ arguments: args }) => args), [[zero], [missing]]);
  assert.deepEqual(payload.items.map(({ id, speaker, seq, bytes }) => [id, speaker, seq, bytes]), [
    ['file:' + zero.toLowerCase(), 'user', 12, 0], ['att:' + hex, 'user', 12, 4],
  ]);
  assert.deepEqual(payload.counts, { user: 2, assistant: 0, image: 1, video: 1 });
  const unreadable = await request('/session?id=absent');
  assert.equal(unreadable.status, 500);
  assert.equal(JSON.parse(unreadable.body).error, 'media-session-failed');
});

test('Windows media paths support single backslashes, quoted spaces and case-insensitive normalized identities', async (t) => {
  const ordinary = file('Photo.PNG');
  const spaced = file('Folder with spaces/clip one.mp4');
  const markdown = file('Folder with spaces/picture two.png');
  const { request } = await mount(t, [session('paths', 1, [
    assistant(1, text(ordinary.replace(/\//g, '\\'), ordinary.toLowerCase(), '"' + spaced.replace(/\//g, '\\') + '"',
      '[picture](' + markdown + ')', '`' + file('not-image.png.exe') + '`', file('not-image.jpg.exe'), 'https://example.invalid/a.png')),
    user(2, text('`' + ordinary.toUpperCase() + '`')),
  ])]);
  const stat = t.mock.method(fs.promises, 'stat', async () => ({ isFile: () => true, size: 12 }));
  const payload = await json(request, '/session?id=paths');
  assert.deepEqual(payload.items.map(({ id, path, speaker }) => [id, path, speaker]), [
    ['file:' + ordinary.toLowerCase(), ordinary, 'user'],
    ['file:' + spaced.toLowerCase(), spaced, 'assistant'],
    ['file:' + markdown.toLowerCase(), markdown, 'assistant'],
  ]);
  assert.deepEqual(stat.mock.calls.map(({ arguments: args }) => args[0]), [ordinary, spaced, markdown]);
});

test('unregistered local paths and attachment hashes cannot preview or reach the filesystem', async (t) => {
  const { request } = await mount(t);
  const stat = t.mock.method(fs.promises, 'stat', async () => { throw new Error('unauthorized read'); });
  for (const path of [previewPath(file('never-registered-secret.png')), '/attachment?sha=' + 'f'.repeat(64)]) {
    const response = await request(path);
    assert.equal(response.status, 404);
    assert.deepEqual(JSON.parse(response.body), { error: 'unknown-media' });
  }
  assert.equal(stat.mock.callCount(), 0);
});

test('a disconnected aggregate request does not schedule further stats or titles', { timeout: 5000 }, async (t) => {
  const paths = Array.from({ length: 10 }, (_, i) => file('queued-' + i + '.mp4'));
  const { url, server, titleReads } = await mount(t, [session('one', 1, [assistant(1, text(...paths))])]);
  let started;
  const poolStarted = new Promise((resolve) => { started = resolve; });
  const pending = [];
  const stat = t.mock.method(fs.promises, 'stat', () => new Promise((resolve) => {
    pending.push(resolve);
    if (pending.length === 6) started();
  }));
  let serverResponse;
  const closed = new Promise((resolve) => {
    server.once('request', (_req, res) => {
      serverResponse = res;
      res.once('close', resolve);
    });
  });
  const req = httpRequest(url + prefix, { agent: false });
  req.on('error', () => {}); // Destroying before headers produces a client-side hangup.
  req.end();
  await poolStarted;
  req.destroy();
  await closed;
  for (const finish of pending) finish({ isFile: () => true, size: 10 });
  await setImmediate();
  assert.deepEqual(stat.mock.calls.map(({ arguments: args }) => args[0]), paths.slice(0, 6));
  assert.deepEqual(titleReads, []);
  assert.equal(serverResponse.headersSent, false);
});

// Keep this policy boundary explicit: the index must stay bounded without a
// test-only knob or a public registry API.
const mediaIndexLimit = 20000;
const registeredImage = (key) => ({ type: 'image', attachment: {
  attachmentId: key.toString(16).padStart(64, '0'), mediaType: 'image/png', name: 'image-' + key,
} });
const registeredId = (key) => 'att:' + key.toString(16).padStart(64, '0');
const mediaAction = (action, id) => '/' + action + '?id=' + encodeURIComponent(id);

async function mediaError(request, action, id, status, error) {
  const response = await request(mediaAction(action, id), undefined, action === 'delete' || action === 'reveal' ? 'POST' : 'GET');
  assert.equal(response.status, status);
  assert.deepEqual(JSON.parse(response.body), { error });
}

test('media registry bounds overflow, keeps accessed items hot and renews registrations only by browsing', { timeout: 15000 }, async (t) => {
  const coldPath = file('registry-cold.mp4');
  const content = [text(coldPath), ...Array.from({ length: mediaIndexLimit - 1 }, (_, i) => registeredImage(100000 + i))];
  const entry = session('registry', 1, [{ type: 'user/message', seq: 1, data: { content } }]);
  const { request } = await mount(t, [entry]);
  t.mock.method(fs.promises, 'stat', async (path) => {
    if (path !== coldPath) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return { isFile: () => true, size: 1 };
  });
  const unlink = t.mock.method(fs, 'unlinkSync', () => { throw new Error('must not delete an evicted file'); });
  const exists = t.mock.method(fs, 'existsSync', () => false);
  const lstat = t.mock.method(fs.promises, 'lstat', async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); });
  const show = async (blocks) => {
    entry.events[0].data.content = blocks;
    return json(request, '/session?id=registry');
  };
  assert.equal((await show(content)).total, mediaIndexLimit);
  // Old identities are still known at capacity; actions and previews add heat.
  const hot = [100000, 100001, 100002, 100003, 100004].map(registeredId);
  await mediaError(request, 'delete', hot[0], 403, 'attachment-protected');
  await mediaError(request, 'thumbnail', hot[1], 404, 'not-found');
  await mediaError(request, 'reveal', hot[2], 404, 'not-found');
  const preview = await request('/attachment?sha=' + hot[4].slice(4));
  assert.equal(preview.status, 404);
  assert.deepEqual(JSON.parse(preview.body), { error: 'not-found' });
  // Re-registering an existing identity must also refresh recency.
  await show([registeredImage(100003)]);
  await show(Array.from({ length: 5 }, (_, i) => registeredImage(200000 + i)));
  const cold = 'file:' + coldPath.toLowerCase();
  const evictedAttachment = registeredId(100005);
  const statCalls = lstat.mock.callCount();
  const existsCalls = exists.mock.callCount();
  for (const id of [cold, evictedAttachment]) {
    for (const action of ['thumbnail', 'reveal', 'delete']) {
      await mediaError(request, action, id, 404, 'unknown-media');
    }
  }
  assert.equal(unlink.mock.callCount(), 0);
  assert.equal(exists.mock.callCount(), existsCalls, 'unknown IDs never reach the filesystem');
  assert.equal(lstat.mock.callCount(), statCalls);
  const forged = await request(mediaAction('delete', cold) + '&path=' + encodeURIComponent(coldPath), undefined, 'POST');
  assert.deepEqual(JSON.parse(forged.body), { error: 'unknown-media' });
  assert.equal(forged.status, 404);
  for (const id of hot) await mediaError(request, 'delete', id, 403, 'attachment-protected');
  // Exactly one cold file and the next four cold attachments were removed.
  await mediaError(request, 'delete', registeredId(100008), 404, 'unknown-media');
  await mediaError(request, 'delete', registeredId(100009), 403, 'attachment-protected');
  const renewed = await show([registeredImage(100005)]);
  assert.equal(renewed.items[0].id, evictedAttachment);
  await mediaError(request, 'delete', evictedAttachment, 403, 'attachment-protected');
  await mediaError(request, 'delete', registeredId(100010), 404, 'unknown-media');
  // Previewing an arbitrary id never registers it, even after eviction.
  const unknown = registeredId(999999);
  assert.equal((await request('/attachment?sha=' + unknown.slice(4))).status, 404);
  await mediaError(request, 'thumbnail', unknown, 404, 'unknown-media');
  await mediaError(request, 'delete', unknown, 404, 'unknown-media');
});

async function tempDir(t) {
  const dir = await fs.promises.mkdtemp(join(tmpdir(), 'dsh-find-media-test-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('evicting a registration during thumbnail work fails closed even after bytes are cached', { timeout: 15000 }, async (t) => {
  const dir = await tempDir(t);
  const prior = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  t.after(() => {
    if (prior === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prior;
  });
  const key = 300000;
  const id = registeredId(key);
  const digest = id.slice(4);
  const bucket = join(dir, 'attachments', 'v1', 'objects', digest.slice(0, 2));
  await fs.promises.mkdir(bucket, { recursive: true });
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  const target = join(bucket, digest);
  await fs.promises.writeFile(target, png);
  const entry = session('inflight', 1, [user(1, registeredImage(key))]);
  const { request } = await mount(t, [entry]);
  const show = () => json(request, '/session?id=inflight');
  await show();
  // A deterministic decoder fixture keeps this authorization test independent
  // of the machine's FFmpeg installation. Production codec tests live separately.
  const decoder = join(dir, 'tools', 'ffmpeg', 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  const realStat = fs.promises.stat;
  t.mock.method(fs.promises, 'access', async () => {});
  t.mock.method(fs.promises, 'stat', (path, ...args) => path === decoder ? { isFile: () => true } : realStat(path, ...args));
  const spawn = t.mock.method(cp, 'spawn', () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.kill = () => true;
    child.stdin = new Writable({
      write(_chunk, _encoding, done) { done(); },
      final(done) {
        done();
        setImmediate().then(() => {
          child.stdout.end(png);
          child.emit('close', 0);
        });
      },
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const realLstat = fs.promises.lstat;
  let release, started;
  const gate = new Promise((resolve) => { release = resolve; });
  const finalStat = new Promise((resolve) => { started = resolve; });
  let checks = 0;
  const lstat = t.mock.method(fs.promises, 'lstat', async (...args) => {
    const stat = await realLstat(...args);
    if (++checks === 2) { started(); await gate; }
    return stat;
  });
  const inflight = request(mediaAction('thumbnail', id));
  await finalStat;
  try {
    entry.events = [{ type: 'user/message', seq: 2, data: {
      content: Array.from({ length: mediaIndexLimit }, (_, i) => registeredImage(400000 + i)),
    } }];
    assert.equal((await show()).total, mediaIndexLimit);
    await mediaError(request, 'delete', id, 404, 'unknown-media');
  } finally {
    release();
  }
  const response = await inflight;
  assert.equal(response.status, 404);
  assert.deepEqual(JSON.parse(response.body), { error: 'unknown-media' });
  assert.equal(spawn.mock.callCount(), 1);
  const reads = lstat.mock.callCount();
  await mediaError(request, 'thumbnail', id, 404, 'unknown-media');
  assert.equal(lstat.mock.callCount(), reads, 'cached bytes cannot bypass expired registration');
  entry.events = [user(3, registeredImage(key))];
  await show();
  const renewed = await request(mediaAction('thumbnail', id));
  assert.equal(renewed.status, 200);
  assert.deepEqual(renewed.body, png);
  assert.equal(spawn.mock.callCount(), 1, 'valid re-registration may reuse stamped cached bytes');
});

const previewPath = (target) => '/file?path=' + encodeURIComponent(target);

function checkPartial(response, type, data, start, end) {
  assert.equal(response.status, 206);
  assert.equal(response.headers['content-type'], type);
  assert.equal(response.headers['content-length'], String(end - start + 1));
  assert.equal(response.headers['content-range'], 'bytes ' + start + '-' + end + '/' + data.length);
  assert.equal(response.headers['accept-ranges'], 'bytes');
  assert.equal(response.headers['cache-control'], 'private, max-age=600');
  assert.deepEqual(response.body, data.subarray(start, end + 1));
}

test('file preview serves unchanged full content and single closed, open-ended and suffix ranges', { timeout: 5000 }, async (t) => {
  const dir = await tempDir(t);
  const target = join(dir, 'fixture.mp4');
  const data = Buffer.from('0123456789');
  await fs.promises.writeFile(target, data);
  const empty = join(dir, 'empty.mp4');
  await fs.promises.writeFile(empty, '');
  const { request } = await mount(t, [session('preview', 1, [assistant(1, text('`' + target + '`', '`' + empty + '`'))])]);
  await json(request, '/session?id=preview');
  const path = previewPath(target);
  const full = await request(path);
  assert.equal(full.status, 200);
  assert.equal(full.headers['content-type'], 'video/mp4');
  assert.equal(full.headers['content-length'], '10');
  assert.equal(full.headers['cache-control'], 'private, max-age=600');
  assert.equal(full.headers['accept-ranges'], 'bytes');
  assert.equal(full.headers['content-range'], undefined);
  assert.deepEqual(full.body, data);
  for (const [range, start, end] of [
    ['bytes=0-0', 0, 0], ['bytes=2-5', 2, 5], ['bytes=7-', 7, 9], ['bytes=-3', 7, 9], ['Bytes=-500', 0, 9],
    ['bytes=7-99999999999999999999999999999', 7, 9],
  ]) checkPartial(await request(path, { range }), 'video/mp4', data, start, end);
  for (const range of ['bytes=10-', 'bytes=7-6', 'bytes=-0', 'bytes=-', 'bytes=x-y', 'bytes=0-1,5-9', 'bytes=99999999999999999999999-']) {
    const response = await request(path, { range });
    assert.equal(response.status, 416, range);
    assert.equal(response.headers['accept-ranges'], 'bytes');
    assert.equal(response.headers['content-range'], 'bytes */10');
    assert.equal(response.headers['content-length'], '0');
    assert.equal(response.body.length, 0);
  }
  assert.deepEqual((await request(path, { range: 'other=0-1' })).body, data);
  const ifRange = await request(path, { range: 'bytes=0-1', 'if-range': '"unknown"' });
  assert.equal(ifRange.status, 200);
  assert.deepEqual(ifRange.body, data);
  const head = await request(path, { range: 'bytes=2-5' }, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-length'], '10');
  assert.equal(head.body.length, 0);

  const fullEmpty = await request(previewPath(empty));
  assert.equal(fullEmpty.status, 200);
  assert.equal(fullEmpty.headers['content-length'], '0');
  assert.equal(fullEmpty.body.length, 0);
  const emptyRange = await request(previewPath(empty), { range: 'bytes=0-' });
  assert.equal(emptyRange.status, 416);
  assert.equal(emptyRange.headers['content-range'], 'bytes */0');
  assert.equal((await request(previewPath(join(dir, 'missing.mp4')), { range: 'bytes=0-' })).status, 404);
  assert.equal((await request(previewPath(join(dir, 'unsupported.txt')), { range: 'bytes=0-' })).status, 415);

  const stat = t.mock.method(fs.promises, 'stat', async () => ({ isFile: () => true, size: 600 * 1024 * 1024 + 1 }));
  const oversized = await request(path, { range: 'bytes=0-0' });
  assert.equal(oversized.status, 413);
  assert.equal(JSON.parse(oversized.body).error, 'too-large');
  assert.equal(stat.mock.callCount(), 1);
});

test('attachment preview sniffs the original bytes even when its served range excludes the signature', { timeout: 5000 }, async (t) => {
  const dir = await tempDir(t);
  const prior = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  t.after(() => {
    if (prior === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prior;
  });
  const bucket = join(dir, 'attachments', 'v1', 'objects', 'aa');
  await fs.promises.mkdir(bucket, { recursive: true });
  const data = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3, 4]);
  await fs.promises.writeFile(join(bucket, hex), data);
  const { request } = await mount(t, [session('one', 1, [user(1, image('valid.png'))])]);
  const listed = (await json(request, '/session?id=one')).items[0];
  const path = listed.url.slice(prefix.length);
  const full = await request(path);
  assert.equal(full.status, 200);
  assert.equal(full.headers['content-type'], 'image/png');
  assert.deepEqual(full.body, data);
  checkPartial(await request(path, { range: 'bytes=-2' }), 'image/png', data, 10, 11);
  assert.equal((await request('/attachment?sha=invalid', { range: 'bytes=0-' })).status, 400);
  assert.equal((await request('/attachment?sha=' + 'b'.repeat(64), { range: 'bytes=0-' })).status, 404);
});

test('disconnecting from a partial response destroys its still-open source stream', { timeout: 5000 }, async (t) => {
  const dir = await tempDir(t);
  const target = join(dir, 'in-flight.mp4');
  await fs.promises.writeFile(target, Buffer.alloc(64));
  const { url, request } = await mount(t, [session('stream', 1, [assistant(1, text('`' + target + '`'))])]);
  await json(request, '/session?id=stream');
  let didRead = false;
  const source = new Readable({
    read() {
      if (didRead) return;
      didRead = true;
      this.push(Buffer.alloc(4));
      // Keep the response open until the client disconnects, never emit EOF.
    },
  });
  const createStream = t.mock.method(fs, 'createReadStream', () => source);
  const closed = new Promise((resolve) => source.once('close', resolve));
  const partial = await new Promise((resolve, reject) => {
    httpRequest(url + prefix + previewPath(target), { headers: { range: 'bytes=4-31' }, agent: false }, (res) => {
      res.on('error', reject);
      res.once('data', (chunk) => {
        resolve({ status: res.statusCode, bytes: chunk.length });
        res.destroy();
      });
    }).on('error', reject).end();
  });
  await closed;
  assert.deepEqual(partial, { status: 206, bytes: 4 });
  assert.equal(source.destroyed, true);
  assert.deepEqual(createStream.mock.calls.map(({ arguments: args }) => args), [[target.replace(/\\/g, '/'), { start: 4, end: 31 }]]);
});

test('media reveal uses POST and safe Explorer arguments for commas and equals signs', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = await tempDir(t);
  const target = join(dir, 'clip,=one.png');
  await fs.promises.writeFile(target, 'image');
  const { request } = await mount(t, [session('reveal', 1, [assistant(1, text('`' + target + '`'))])]);
  const listed = (await json(request, '/session?id=reveal')).items[0];
  const spawn = t.mock.method(cp, 'spawn', () => {
    const child = new EventEmitter();
    child.unref = () => {};
    process.nextTick(() => child.emit('spawn'));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  assert.equal((await request(mediaAction('reveal', listed.id))).status, 405);
  const response = await request(mediaAction('reveal', listed.id), undefined, 'POST');
  assert.equal(response.status, 200);
  const [executable, args] = spawn.mock.calls[0].arguments;
  assert.equal(executable, 'explorer.exe');
  assert.ok(args[0].startsWith('/select,file:///'));
  assert.ok(args[0].includes('clip%2C%3Done.png'));
});

test('media removal rejects a replaced registered file without moving it', { skip: process.platform !== 'win32' }, async (t) => {
  const target = file('replacement-check.png');
  const { request } = await mount(t, [session('replacement', 1, [assistant(1, text(target))])]);
  t.mock.method(fs.promises, 'stat', async () => ({ isFile: () => true, size: 12, dev: 1, ino: 2, mtimeMs: 3, ctimeMs: 4, birthtimeMs: 5 }));
  const listed = (await json(request, '/session?id=replacement')).items[0];
  t.mock.method(fs.promises, 'lstat', async () => ({ isFile: () => true, size: 12, dev: 1, ino: 99, mtimeMs: 3, ctimeMs: 4, birthtimeMs: 5 }));
  const rename = t.mock.method(fs.promises, 'rename', () => { throw new Error('must not move a replaced file'); });
  const response = await request(mediaAction('delete', listed.id), undefined, 'POST');
  assert.equal(response.status, 409);
  assert.deepEqual(JSON.parse(response.body), { error: 'media-changed' });
  assert.equal(rename.mock.callCount(), 0);
});

test('media removal writes restore metadata before moving into a unique same-directory recovery folder', { skip: process.platform !== 'win32' }, async (t) => {
  const target = file('recovery.png');
  const { request } = await mount(t, [session('recovery', 1, [assistant(1, text(target))])]);
  const fileStat = { isFile: () => true, size: 12, dev: 1, ino: 2, mtimeMs: 3, ctimeMs: 4, birthtimeMs: 5 };
  t.mock.method(fs.promises, 'stat', async () => fileStat);
  const listed = (await json(request, '/session?id=recovery')).items[0];
  const steps = [];
  t.mock.method(fs.promises, 'lstat', async (path) => path === listed.path ? fileStat : { isDirectory: () => true, isSymbolicLink: () => false });
  t.mock.method(fs.promises, 'mkdir', async (...args) => { steps.push(['mkdir', ...args]); });
  t.mock.method(fs.promises, 'writeFile', async (...args) => { steps.push(['manifest', ...args]); });
  t.mock.method(fs.promises, 'rename', async (...args) => { steps.push(['move', ...args]); });
  const unlink = t.mock.method(fs.promises, 'unlink', () => { throw new Error('permanent deletion forbidden'); });
  const response = await request(mediaAction('delete', listed.id), undefined, 'POST');
  assert.equal(response.status, 200);
  assert.deepEqual(steps.map(([name]) => name), ['mkdir', 'mkdir', 'manifest', 'move']);
  assert.ok(steps[1][1].includes('.dsh-find-trash'));
  assert.match(steps[1][1], /[\\/][0-9a-f-]{36}$/);
  const [operation, manifestPath, content, options] = steps[2];
  assert.equal(operation, 'manifest');
  assert.equal(manifestPath, join(steps[1][1], 'restore.json'));
  assert.equal(options.flag, 'wx');
  const manifest = JSON.parse(content);
  assert.equal(manifest.originalPath, listed.path);
  assert.equal(manifest.name, 'recovery.png');
  assert.ok(Number.isFinite(Date.parse(manifest.movedAt)));
  assert.deepEqual(steps[3], ['move', listed.path, JSON.parse(response.body).trashPath]);
  assert.equal(unlink.mock.callCount(), 0);
});

test('recovery move failure keeps registration and never falls back to permanent deletion', { skip: process.platform !== 'win32' }, async (t) => {
  const target = file('move-failed.png');
  const { request } = await mount(t, [session('move-failed', 1, [assistant(1, text(target))])]);
  const fileStat = { isFile: () => true, size: 12, dev: 1, ino: 2, mtimeMs: 3, ctimeMs: 4, birthtimeMs: 5 };
  t.mock.method(fs.promises, 'stat', async () => fileStat);
  const listed = (await json(request, '/session?id=move-failed')).items[0];
  t.mock.method(fs.promises, 'lstat', async (path) => path === listed.path ? fileStat : { isDirectory: () => true, isSymbolicLink: () => false });
  t.mock.method(fs.promises, 'mkdir', async () => {});
  const metadata = t.mock.method(fs.promises, 'writeFile', async () => {});
  const rename = t.mock.method(fs.promises, 'rename', async () => { throw Object.assign(new Error('access denied'), { code: 'EACCES' }); });
  const unlink = t.mock.method(fs.promises, 'unlink', () => { throw new Error('permanent deletion forbidden'); });
  const unlinkSync = t.mock.method(fs, 'unlinkSync', () => { throw new Error('permanent deletion forbidden'); });
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await request(mediaAction('delete', listed.id), undefined, 'POST');
    assert.equal(response.status, 500);
    assert.equal(JSON.parse(response.body).error, 'delete-failed');
  }
  assert.equal(metadata.mock.callCount(), 2);
  assert.equal(rename.mock.callCount(), 2);
  assert.notEqual(rename.mock.calls[0].arguments[1], rename.mock.calls[1].arguments[1]);
  assert.equal(unlink.mock.callCount(), 0);
  assert.equal(unlinkSync.mock.callCount(), 0);
});

test('media removal refuses source links, directories and redirected recovery folders', { skip: process.platform !== 'win32' }, async (t) => {
  const target = file('protected-removal.png');
  const { request } = await mount(t, [session('protected-removal', 1, [assistant(1, text(target))])]);
  const fileStat = { isFile: () => true, size: 12, dev: 1, ino: 2, mtimeMs: 3, ctimeMs: 4, birthtimeMs: 5 };
  t.mock.method(fs.promises, 'stat', async () => fileStat);
  const listed = (await json(request, '/session?id=protected-removal')).items[0];
  let safeSource = false;
  const check = t.mock.method(fs.promises, 'lstat', async (path) => path === listed.path
    ? safeSource ? fileStat : { isFile: () => false }
    : { isDirectory: () => true, isSymbolicLink: () => true });
  const mkdir = t.mock.method(fs.promises, 'mkdir', async () => {});
  const rename = t.mock.method(fs.promises, 'rename', () => { throw new Error('unsafe target'); });
  const metadata = t.mock.method(fs.promises, 'writeFile', () => { throw new Error('unsafe target'); });
  assert.equal((await request(mediaAction('delete', listed.id), undefined, 'POST')).status, 409);
  assert.equal(mkdir.mock.callCount(), 0);
  safeSource = true;
  assert.equal((await request(mediaAction('delete', listed.id), undefined, 'POST')).status, 500);
  assert.equal(check.mock.callCount(), 3);
  assert.equal(rename.mock.callCount(), 0);
  assert.equal(metadata.mock.callCount(), 0);
});
