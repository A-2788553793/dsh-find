import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { apply } from './index.js';

const query = 'needle';
const workspaces = [
  { id: 'a', path: 'E:/A', title: 'Workspace A' },
  { id: 'b', path: 'E:/B', title: 'Workspace B' },
];
const session = (id, cwd = 'E:/A', createdAt = 1) => ({ header: { id, cwd, createdAt } });
const user = (seq, text = query) => ({
  seq, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
});
const assistant = (seq, ...blocks) => ({
  seq, type: 'assistant/message', data: { message: { role: 'assistant', content: blocks.map(([type, text]) => ({ type, text })) } },
});
const candidate = (seq = 1, text = query) => ({ seq, type: 'user/message', text });
const title = (sessionId, text) => ({ status: 'fulfilled', sessionId, value: { title: { title: text } } });

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function mount(overrides = {}, archivedSessionIds = [], sharedSessionQuery) {
  const services = {
    connection: { requestRejection: () => undefined },
    workspaceRegistry: { list: () => workspaces, archivedSessionIds },
    sessionQuery: sharedSessionQuery ?? {
      listSessions: async () => [session('only')],
      filterEvents: async () => [candidate()],
      readSession: async () => ({ events: [user(1)] }),
      readTitleSnapshots: async () => [],
      ...overrides,
    },
  };
  let route;
  apply({ get: (key) => services[key], webServer: { register: (value) => { route = value; } } });
  assert.equal(route.path, '/dsh-find');
  return (params = {}) => {
    const response = deferred();
    const writes = [];
    const res = new EventEmitter();
    res.writableEnded = false;
    res.destroyed = false;
    res.writeHead = (status) => { writes.push('head'); res.statusCode = status; };
    res.end = (body) => {
      writes.push('end');
      res.writableEnded = true;
      response.resolve({ status: res.statusCode, body: JSON.parse(body) });
    };
    const args = new URLSearchParams({ q: query, ...params });
    route.handler({ url: '/dsh-find/search?' + args, method: 'GET' }, res);
    return {
      response: response.promise,
      writes,
      closeListeners: () => res.listenerCount('close'),
      disconnect() { res.destroyed = true; res.emit('close'); },
    };
  };
}

for (const stage of ['listSessions', 'filterEvents', 'readSession', 'readTitleSnapshots']) {
  test('client disconnect while ' + stage + ' is in flight stops subsequent search work and responses', async () => {
    const records = Array.from({ length: 10 }, (_, id) => session('session-' + id));
    const gate = deferred();
    const started = deferred();
    const calls = [];
    let signal;
    let visitedEvents = 0;
    const event = { ...user(1), get seq() { visitedEvents += 1; return 1; } };
    const request = mount({
      listSessions: (receivedSignal) => {
        calls.push(['listSessions']);
        signal = receivedSignal;
        if (stage !== 'listSessions') return records;
        started.resolve();
        return gate.promise;
      },
      filterEvents: (...args) => {
        calls.push(['filterEvents', ...args]);
        if (stage !== 'filterEvents') return [candidate()];
        if (calls.filter(([name]) => name === 'filterEvents').length === 8) started.resolve();
        return gate.promise;
      },
      readSession: (...args) => {
        calls.push(['readSession', ...args]);
        if (stage !== 'readSession') return { events: ['filterEvents', 'readTitleSnapshots'].includes(stage) ? [] : [user(1)] };
        if (calls.filter(([name]) => name === 'readSession').length === 8) started.resolve();
        return gate.promise;
      },
      readTitleSnapshots: (ids, receivedSignal) => {
        calls.push(['readTitleSnapshots', ids, receivedSignal]);
        if (stage !== 'readTitleSnapshots') return [];
        started.resolve();
        return gate.promise;
      },
    })();
    await started.promise;
    const callsBeforeDisconnect = calls.slice();
    request.disconnect();
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, true);
    if (stage === 'listSessions') gate.resolve(records); // Even a service that returns after cancellation must stop the pipeline.
    if (stage === 'filterEvents') gate.resolve([candidate()]);
    if (stage === 'readSession') gate.resolve({ events: [event] });
    if (stage === 'readTitleSnapshots') gate.reject(signal.reason);
    await setImmediate(); // Drain the route's promise continuations after the in-flight work settles.
    assert.deepEqual(calls, callsBeforeDisconnect);
    assert.deepEqual(request.writes, []);
    assert.equal(visitedEvents, 0);
    for (const [name, ...args] of calls) {
      if (name === 'filterEvents') assert.deepEqual(args, [args[0], [
        { kind: 'text', text: query },
        { kind: 'type', values: ['user/message', 'assistant/message', 'tool/result'] },
      ]]);
      if (name === 'readSession') assert.equal(args.length, 1);
      if (name === 'readTitleSnapshots') assert.equal(args[1], signal);
    }
  });
}

for (const stage of ['filterEvents', 'readSession']) {
  test('shared search budget survives four cancel/restart rounds during ' + stage, { timeout: 5000 }, async () => {
    const pending = [];
    const calls = [];
    let generation = 0;
    let active = 0;
    let peak = 0;
    let blocked = true;
    const serviceCall = async (name, id, args) => {
      calls.push({ name, id, args });
      peak = Math.max(peak, ++active);
      try {
        if (blocked && name === stage) {
          const gate = deferred();
          pending.push({ id, ...gate });
          await gate.promise;
        }
        return name === 'filterEvents' ? [candidate()] : { events: stage === 'filterEvents' ? [] : [user(1)] };
      } finally {
        active -= 1;
      }
    };
    const service = {
      listSessions: async () => {
        const round = generation++;
        return Array.from({ length: 12 }, (_, id) => session(round + '-' + id));
      },
      filterEvents: (...args) => serviceCall('filterEvents', args[0], args),
      readSession: (...args) => serviceCall('readSession', args[0], args),
      readTitleSnapshots: async () => [],
    };
    // Separate route registrations still share the exact same service budget.
    const starts = [mount({}, [], service), mount({}, [], service)];
    const cancelled = [];
    for (let round = 0; round < 4; round++) {
      const request = starts[round % 2]();
      cancelled.push(request);
      await setImmediate();
      assert.equal(pending.length, 8, 'cancel/restart must not start another batch');
      assert.equal(active, 8, 'old calls still occupy their slots');
      request.disconnect();
      await setImmediate();
      assert.equal(request.closeListeners(), 0, 'cancelled callers settle before their I/O');
    }
    const current = starts[0]();
    await setImmediate();
    assert.equal(pending.length, 8);
    // A different service must not be held behind this stalled service.
    assert.equal((await mount()().response).status, 200);
    pending[0].resolve();
    await setImmediate();
    assert.equal(pending.length, 9, 'one real completion frees exactly one slot');
    assert.equal(pending[8].id, '4-0', 'cancelled queued generations never run');
    assert.equal(active, 8);
    assert.equal(peak, 8);
    blocked = false;
    // Late rejections must be handled and release slots just like success.
    for (const [index, gate] of pending.entries()) {
      if (index % 2) gate.reject(new Error('late service failure'));
      else gate.resolve();
    }
    const { status, body } = await current.response;
    assert.equal(status, 200);
    assert.equal(body.hits.length, 12);
    assert.equal(active, 0);
    assert.equal(peak, 8);
    assert.ok(calls.every(({ id }) => id.startsWith('0-') || id.startsWith('4-')));
    for (const { name, args } of calls) {
      if (name === 'readSession') assert.equal(args.length, 1);
      else assert.deepEqual(args, [args[0], [
        { kind: 'text', text: query },
        { kind: 'type', values: ['user/message', 'assistant/message', 'tool/result'] },
      ]]);
    }
    for (const request of cancelled) assert.deepEqual(request.writes, []);
  });
}

test('simultaneous live searches share one combined filter and replay limit and recover from throws', { timeout: 5000 }, async () => {
  let active = 0;
  let peak = 0;
  let mixed = false;
  const stages = { filterEvents: 0, readSession: 0 };
  const call = async (stage, id) => {
    peak = Math.max(peak, ++active);
    stages[stage] += 1;
    mixed ||= stages.filterEvents > 0 && stages.readSession > 0;
    try {
      await setImmediate();
      if (id === 'broken') throw new Error('unreadable');
      if (stage === 'filterEvents') return [candidate()];
      return { events: Number(id) % 2 === 0 ? [] : [user(1)] };
    } finally {
      active -= 1;
      stages[stage] -= 1;
    }
  };
  const start = mount({
    listSessions: async () => [...Array.from({ length: 11 }, (_, id) => session(String(id))), session('broken'), session('sync')],
    filterEvents: (id) => {
      if (id === 'sync') throw new Error('synchronous index failure');
      return call('filterEvents', id);
    },
    readSession: (id) => {
      if (id === 'sync') throw new Error('Synchronous raw log failure');
      return call('readSession', id);
    },
  });
  const responses = await Promise.all(Array.from({ length: 4 }, () => start().response));
  assert.equal(peak, 8);
  assert.equal(active, 0);
  assert.equal(mixed, true, 'filter and replay calls overlap within one shared budget');
  for (const { status, body } of responses) {
    assert.equal(status, 200);
    assert.equal(body.hits.length, 11);
  }
  assert.equal((await start().response).body.hits.length, 11, 'failed calls do not leak slots');
});

test('raw event traversal stops only when both per-session channels are full', async () => {
  let visitedTail = 0;
  const tail = { ...user(4), get seq() { visitedTail += 1; return 4; } };
  const request = mount({
    readSession: async () => ({ events: [user(1), user(2), assistant(3, ['reasoning', query]), tail] }),
  })({ perSession: 1 });
  const { status, body } = await request.response;
  assert.equal(status, 200);
  // The raw reasoning event does not appear in candidate seqs; it still contributes a hit.
  assert.deepEqual(body.hits.map(({ seq, channel }) => [seq, channel]), [[1, 'conversation'], [3, 'thinking']]);
  assert.deepEqual(body.counts, { thinking: 1, conversation: 1 });
  assert.deepEqual(body.truncatedChannels, { thinking: false, conversation: false });
  assert.equal(visitedTail, 0);
});

test('sorts and caps both channels while reusing log titles and batching only indexed fallback titles', async () => {
  const titleRequests = [];
  const records = [
    session('archived', 'E:/A', 100), session('orphan', 'E:/other', 100),
    session('a-old', 'E:/A', 1), session('b-new', 'E:/B', 20), session('a-new', 'e:\\a', 2),
    session('b-old', 'E:/B', 10), { header: { id: 'subagent', origin: 'subagent' } }, session('miss'),
  ];
  const events = {
    'a-new': [assistant(1, ['text', 'needle needle'], ['reasoning', query]), user(2), assistant(3, ['reasoning', query])],
    'a-old': [assistant(1, ['reasoning', query])],
    'b-new': [assistant(1, ['reasoning', query], ['text', query])],
    orphan: [user(1)],
    archived: [assistant(1, ['reasoning', query], ['text', query])],
  };
  for (const id of ['a-new', 'orphan', 'archived']) events[id].push({ type: 'session/title', data: { title: 'Title for ' + id } });
  events['b-new'].push({ type: 'session/title', data: { title: '' } });
  const start = mount({
    listSessions: async () => records,
    filterEvents: async (id) => id === 'miss' ? [] : [candidate()],
    readSession: async (id) => {
      if (!events[id]) throw new Error('Raw log unavailable');
      return { events: events[id] };
    },
    readTitleSnapshots: async (ids) => {
      titleRequests.push(ids);
      return ids.flatMap((id) => {
        if (id === 'a-old') return [{ status: 'rejected', sessionId: id, reason: new Error('Title unavailable') }];
        if (id === 'b-new') return [title(id, '')];
        if (id === 'b-old') return [{ status: 'fulfilled', sessionId: id, value: {} }];
        return [title(id, 'Title for ' + id)];
      });
    },
  }, ['archived']);
  const describeHits = (hits) => hits.map(({ sessionId, seq, channel, title }) => [sessionId, seq, channel, title]);
  const kept = [
    ['a-new', 1, 'conversation', 'Title for a-new'], ['a-new', 1, 'thinking', 'Title for a-new'],
    ['a-new', 2, 'conversation', 'Title for a-new'], ['a-new', 3, 'thinking', 'Title for a-new'],
    ['a-old', 1, 'thinking', null], ['b-new', 1, 'thinking', null], ['b-new', 1, 'conversation', null],
    ['b-old', 1, 'conversation', null],
  ];
  const small = await start({ total: 4, perSession: 2 }).response;
  assert.equal(small.status, 200);
  assert.deepEqual(describeHits(small.body.hits), kept);
  assert.equal(small.body.hits[0].occurrences, 2);
  assert.equal(small.body.hits[0].workspaceId, 'a');
  assert.equal(small.body.hits.at(-1).speaker, 'user'); // Indexed-document fallback for b-old.
  assert.equal(small.body.sessionsScanned, 7);
  assert.equal(small.body.sessionsMatched, 6);
  assert.equal(small.body.totalHits, 8);
  assert.equal(small.body.archivedHits, 0);
  assert.equal(small.body.truncated, true);
  assert.deepEqual(small.body.counts, { thinking: 4, conversation: 4 });
  assert.deepEqual(small.body.truncatedChannels, { thinking: true, conversation: true });
  assert.deepEqual(titleRequests, [['b-old']]);

  const oneChannel = await start({ total: 5, perSession: 2 }).response;
  assert.equal(oneChannel.status, 200);
  assert.deepEqual(oneChannel.body.counts, { thinking: 5, conversation: 5 });
  assert.deepEqual(oneChannel.body.truncatedChannels, { thinking: false, conversation: true });
  assert.deepEqual(describeHits(oneChannel.body.hits).at(-1), ['archived', 1, 'thinking', 'Title for archived']);
  assert.equal(oneChannel.body.archivedHits, 1);
  assert.deepEqual(titleRequests[1], ['b-old']);

  const full = await start({ total: 20, perSession: 2 }).response;
  assert.equal(full.status, 200);
  assert.deepEqual(describeHits(full.body.hits), [...kept,
    ['orphan', 1, 'conversation', 'Title for orphan'], ['archived', 1, 'thinking', 'Title for archived'],
    ['archived', 1, 'conversation', 'Title for archived'],
  ]);
  assert.equal(full.body.truncated, false);
  assert.equal(full.body.archivedHits, 2);
  assert.deepEqual(full.body.counts, { thinking: 5, conversation: 6 });
  assert.deepEqual(titleRequests[2], ['b-old']);
});

test('a title batch failure falls back to null, and an empty result skips the batch', async () => {
  let titleReads = 0;
  const readTitleSnapshots = async () => { titleReads += 1; throw new Error('Titles unavailable'); };
  const hit = await mount({ readSession: async () => ({ events: [] }), readTitleSnapshots })().response;
  assert.equal(hit.status, 200);
  assert.equal(hit.body.hits[0].title, null);
  const miss = await mount({ readSession: async () => ({ events: [] }), filterEvents: async () => [], readTitleSnapshots })().response;
  assert.equal(miss.status, 200);
  assert.deepEqual(miss.body.hits, []);
  assert.equal(titleReads, 1);
});

test('locations retain real message identities and original content indices across event types', async () => {
  const userEvent = {
    seq: 10, type: 'user/message', data: {
      id: 'user-id', role: 'user', source: { kind: 'user' },
      content: [
        { type: 'image', attachment: {} }, null, { type: 'text', text: '' },
        { type: 'file', text: query }, { type: 'text', text: 'prefix\n\nsecond NeEdLe needle' },
      ],
    },
  };
  const assistantEvent = {
    seq: 20, type: 'assistant/message', data: {
      turn: 7, step: 2, stream: [], message: {
        id: 'assistant-id', role: 'assistant', source: { kind: 'model', provider: 'test', model: 'test' },
        content: [
          { type: 'text', text: 'no match' }, { type: 'tool-call', id: 'call-id', name: 'test', arguments: query },
          { type: 'reasoning', text: 'why NEEDLE' }, { type: 'image', attachment: {} },
          { type: 'text', text: 'answer needle' }, { type: 'text', text: 'needle again needle' },
        ],
      },
    },
  };
  const toolEvent = {
    seq: 30, type: 'tool/result', data: {
      turn: 7, step: 2, message: {
        id: 'tool-message-id', role: 'tool', toolCallId: 'call-id', source: { kind: 'tool', callId: 'call-id' },
        content: [{ type: 'image', attachment: {} }, { type: 'text', text: 'result NEEDLE' }],
      },
    },
  };
  const { status, body } = await mount({
    filterEvents: async () => [candidate(10), candidate(20), candidate(30)],
    readSession: async () => ({ events: [userEvent, assistantEvent, assistantEvent, toolEvent] }),
  })({ perSession: 20 }).response;
  assert.equal(status, 200);
  assert.deepEqual(body.hits.map(({ seq, type, channel, role, speaker, snippet, offset, occurrences, location }) => ({
    seq, type, channel, role, speaker, snippet, offset, occurrences, location,
  })), [
    { seq: 10, type: 'user/message', channel: 'conversation', role: 'user', speaker: 'user',
      snippet: 'second NeEdLe needle', offset: 7, occurrences: 2,
      location: { messageId: 'user-id', contentIndex: 4, matchOffset: 15 } },
    { seq: 20, type: 'assistant/message', channel: 'thinking', role: 'assistant', speaker: 'assistant',
      snippet: 'why NEEDLE', offset: 4, occurrences: 1,
      location: { messageId: 'assistant-id', turn: 7, step: 2, contentIndex: 2, matchOffset: 4 } },
    { seq: 20, type: 'assistant/message', channel: 'conversation', role: 'assistant', speaker: 'assistant',
      snippet: 'answer needle', offset: 7, occurrences: 1,
      location: { messageId: 'assistant-id', turn: 7, step: 2, contentIndex: 4, matchOffset: 7 } },
    { seq: 20, type: 'assistant/message', channel: 'conversation', role: 'assistant', speaker: 'assistant',
      snippet: 'needle again needle', offset: 0, occurrences: 2,
      location: { messageId: 'assistant-id', turn: 7, step: 2, contentIndex: 5, matchOffset: 0 } },
    { seq: 30, type: 'tool/result', channel: 'conversation', role: 'tool', speaker: 'tool',
      snippet: 'result NEEDLE', offset: 7, occurrences: 1,
      location: { messageId: 'tool-message-id', turn: 7, step: 2, callId: 'call-id', contentIndex: 1, matchOffset: 7 } },
  ]);
  assert.deepEqual(body.counts, { thinking: 1, conversation: 4 });
  assert.equal(body.totalHits, 5);
  assert.ok(body.hits.every(({ clippedStart, clippedEnd }) => clippedEnd === false));
  assert.equal(body.hits[0].clippedStart, true);
});

test('locations omit absent identity fields and preserve zero turn and step without inferring user context', async () => {
  const direct = user(1);
  const nested = assistant(2, ['text', query]);
  nested.data.turn = 0;
  nested.data.step = 0;
  const tool = {
    seq: 3, type: 'tool/result', data: {
      turn: 0, step: 0,
      message: { role: 'tool', source: { kind: 'tool', callId: 'source-call-id' }, content: [{ type: 'text', text: query }] },
    },
  };
  const { body } = await mount({ readSession: async () => ({ events: [direct, nested, tool] }) })().response;
  assert.deepEqual(body.hits.map(({ location }) => location), [
    { contentIndex: 0, matchOffset: 0 },
    { turn: 0, step: 0, contentIndex: 0, matchOffset: 0 },
    { turn: 0, step: 0, callId: 'source-call-id', contentIndex: 0, matchOffset: 0 },
  ]);
});

for (const raw of [[], null]) {
  test('document-only fallback has a document-relative offset but no invented message location: ' + JSON.stringify(raw), async () => {
    const text = 'prefix\n\nsecond NEEDLE needle';
    const { status, body } = await mount({
      filterEvents: async () => [candidate(41, text)],
      readSession: async () => { if (raw === null) throw new Error('Raw log unavailable'); return { events: raw }; },
    })().response;
    assert.equal(status, 200);
    assert.deepEqual(body.hits[0].location, { matchOffset: 15 });
    assert.equal(body.hits[0].seq, 41);
    assert.equal(body.hits[0].type, 'user/message');
    assert.equal(body.hits[0].snippet, 'second NEEDLE needle');
    assert.equal(body.hits[0].offset, 7);
    assert.equal(body.hits[0].occurrences, 2);
    assert.equal(body.hits[0].role, null);
  });
}

test('snippet and location offsets both use original UTF-16 text across Unicode expansion', async () => {
  const text = '\u0130\u{1f600} needle';
  for (const fallback of [false, true]) {
    const { body } = await mount({
      filterEvents: async () => [candidate(1, text)],
      readSession: async () => ({ events: fallback ? [] : [user(1, text)] }),
    })().response;
    assert.equal(body.hits[0].location.matchOffset, 4);
    assert.equal(body.hits[0].offset, 4);
    assert.equal(body.hits[0].snippet, text);
    assert.equal(body.hits[0].occurrences, 1);
  }
});

test('reasoning-only matches search raw logs without a semantic index prefilter or title reread', async () => {
  const latestTitle = 'Latest local title';
  const { status, body } = await mount({
    filterEvents: () => assert.fail('A semantic index would omit the reasoning-only match'),
    readTitleSnapshots: () => assert.fail('The raw log already contains its title'),
    readSession: async () => ({ events: [
      { type: 'session/title', data: { title: 'Previous title' } },
      assistant(2, ['reasoning', 'a hidden NEEDLE here'], ['text', 'visible answer without the keyword']),
      { type: 'session/title', data: { title: latestTitle } },
    ] }),
  })().response;
  assert.equal(status, 200);
  assert.equal(body.sessionsMatched, 1);
  assert.equal(body.hits.length, 1);
  assert.equal(body.hits[0].channel, 'thinking');
  assert.equal(body.hits[0].title, latestTitle);
  assert.equal(body.hits[0].location.matchOffset, 9);
});

for (const example of [
  { text: 'prefix quick\n \tbrown tail QUICK  BROWN', q: 'quick brown', offset: 7, occurrences: 2 },
  { text: 'prefix quick\n\nbrown tail', snippet: 'prefix quick\n\nbrown', q: 'quick   brown', offset: 7, occurrences: 1 },
  { text: 'prefix A.*\n[x]\t(y)? end aZZ x y', q: 'a.* [x] (y)?', offset: 7, occurrences: 1 },
  { text: '\u0130\u{1f600} NEEDLE needle', q: 'needle', offset: 4, occurrences: 2 },
  { text: 'prefix \u0130\u{1f600}\nNEEDLE tail', q: 'i\u0307\u{1f600}  needle', offset: 7, occurrences: 1 },
]) {
  test('literal whitespace-flexible matches retain snippet and message offsets: ' + JSON.stringify(example.q), async () => {
    for (const fallback of [false, true]) {
      const { status, body } = await mount({
        readSession: async () => ({ events: fallback ? [] : [user(1, example.text)] }),
        filterEvents: async () => [candidate(1, example.text)],
      })({ q: example.q }).response;
      assert.equal(status, 200);
      assert.equal(body.hits.length, 1);
      const hit = body.hits[0];
      assert.equal(hit.location.matchOffset, example.offset);
      assert.equal(hit.offset, example.offset);
      assert.equal(hit.snippet, example.snippet ?? example.text);
      assert.equal(hit.occurrences, example.occurrences);
    }
  });
}

test('very long whitespace within a match produces a bounded snippet and retains the original message offset', async () => {
  const prefix = 'prefix \u0130\u{1f600} ';
  const text = prefix + 'alpha' + ' '.repeat(10000) + 'beta suffix alpha beta';
  for (const fallback of [false, true]) {
    const { status, body } = await mount({
      readSession: async () => ({ events: fallback ? [] : [user(1, text)] }),
      filterEvents: async () => [candidate(1, text)],
    })({ q: 'alpha beta', maxChars: 120 }).response;
    assert.equal(status, 200);
    assert.equal(body.hits.length, 1);
    const hit = body.hits[0];
    assert.equal(hit.snippet, 'alpha beta');
    assert.equal(hit.offset, 0);
    assert.equal(hit.location.matchOffset, prefix.length);
    assert.equal(hit.clippedStart, true);
    assert.equal(hit.clippedEnd, true);
    assert.equal(hit.occurrences, 2);
    assert.deepEqual(body.counts, { thinking: 0, conversation: 1 });
    assert.ok(JSON.stringify(body).length < 2000, 'Whitespace must not inflate the response beyond the snippet budget');
  }
});

test('find_text reports same-named workspaces as distinct groups with their paths', async () => {
  for (const registeredWorkspaces of [
    [{ id: 'left', path: 'E:/left', title: 'Same name' }, { id: 'right', path: 'E:/right', title: 'Same name' }],
    [],
  ]) {
    let registered;
    const services = {
      connection: { requestRejection: () => undefined },
      workspaceRegistry: { list: () => registeredWorkspaces, archivedSessionIds: [] },
      tools: { register: (tool) => { registered = tool; } },
      sessionQuery: {
        listSessions: async () => [session('left-chat', 'E:/left'), session('right-chat', 'E:/right')],
        readSession: async (id) => ({ events: [user(1), { type: 'session/title', data: { title: id } }] }),
        filterEvents: () => assert.fail('The report should use raw session matches'),
        readTitleSnapshots: () => assert.fail('The report should reuse logged session titles'),
      },
    };
    apply({ get: (key) => services[key], webServer: { register() {} } });
    const result = await registered.execute({ query }, { signal: new AbortController().signal });
    const headings = result.text.split('\n').filter((line) => line.startsWith('■ 工作区'));
    assert.equal(headings.length, 2);
    const name = registeredWorkspaces.length ? 'Same name' : '未归属工作区';
    assert.deepEqual(headings, [`■ 工作区「${name}」（E:/left）`, `■ 工作区「${name}」（E:/right）`]);
    const groups = result.text.split('■ 工作区').slice(1);
    assert.ok(groups[0].includes('left-chat'));
    assert.ok(!groups[0].includes('right-chat'));
    assert.ok(groups[1].includes('right-chat'));
    assert.ok(!groups[1].includes('left-chat'));
  }
});

test('prepared observations use cancellable projection-free reads and release each lease after extracting results', async () => {
  const reads = [];
  const disposed = [];
  const { status, body } = await mount({
    listSessions: async () => [session('first'), session('second')],
    readSession: () => assert.fail('Prepared observations replace the legacy replay read'),
    filterEvents: () => assert.fail('Successful raw observations need no indexed fallback'),
    readTitleSnapshots: () => assert.fail('Observation log titles need no second read'),
    observeSession: async (id, options) => {
      reads.push({ id, options });
      return {
        header: { id },
        events: [user(1), { type: 'session/title', data: { title: 'Title ' + id } }],
        [Symbol.dispose]() { disposed.push(id); },
      };
    },
  })().response;
  assert.equal(status, 200);
  assert.deepEqual(body.hits.map(({ sessionId, title }) => [sessionId, title]), [
    ['first', 'Title first'], ['second', 'Title second'],
  ]);
  assert.deepEqual(disposed.sort(), ['first', 'second']);
  assert.equal(reads.length, 2);
  for (const { options } of reads) {
    assert.equal(options.projectionMode, 'none');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.signal.aborted, false);
  }
});

test('an observation lease is released before an extraction failure falls back to indexed documents', async () => {
  let disposed = 0;
  const { status, body } = await mount({
    observeSession: async () => ({
      get events() { throw new Error('Observation contents unavailable'); },
      [Symbol.dispose]() { disposed += 1; },
    }),
    filterEvents: async () => {
      assert.equal(disposed, 1);
      return [candidate()];
    },
  })().response;
  assert.equal(status, 200);
  assert.equal(body.hits.length, 1);
  assert.equal(disposed, 1);
});

test('disconnecting a prepared observation read releases late leases without scheduling more work', async () => {
  const gates = [];
  let disposed = 0;
  let receivedSignal;
  const request = mount({
    listSessions: async () => Array.from({ length: 12 }, (_, id) => session(String(id))),
    observeSession: async (id, options) => {
      receivedSignal = options.signal;
      const gate = deferred();
      gates.push(gate);
      await gate.promise;
      return { events: [user(1)], [Symbol.dispose]() { disposed += 1; } };
    },
    filterEvents: () => assert.fail('Cancellation must not fall back to another source'),
    readTitleSnapshots: () => assert.fail('Cancelled searches must not reread titles'),
  })();
  await setImmediate();
  assert.equal(gates.length, 8);
  request.disconnect();
  assert.equal(receivedSignal.aborted, true);
  for (const gate of gates) gate.resolve();
  await setImmediate();
  assert.equal(disposed, 8);
  assert.equal(gates.length, 8);
  assert.deepEqual(request.writes, []);
  assert.equal(request.closeListeners(), 0);
});

test('find_text forwards tool cancellation and stops scheduling raw session reads', async () => {
  const gates = [];
  let registered;
  let receivedSignal;
  let disposed = 0;
  const services = {
    connection: { requestRejection: () => undefined },
    workspaceRegistry: { list: () => workspaces, archivedSessionIds: [] },
    tools: { register: (tool) => { registered = tool; } },
    sessionQuery: {
      listSessions: async (signal) => {
        receivedSignal = signal;
        return Array.from({ length: 12 }, (_, id) => session(String(id)));
      },
      observeSession: async (id, options) => {
        assert.equal(options.signal, receivedSignal);
        const gate = deferred();
        gates.push(gate);
        await gate.promise;
        return { events: [user(1)], [Symbol.dispose]() { disposed += 1; } };
      },
      filterEvents: () => assert.fail('A cancelled tool must not read the index'),
      readTitleSnapshots: () => assert.fail('A cancelled tool must not read titles'),
    },
  };
  apply({ get: (key) => services[key], webServer: { register() {} } });
  assert.equal(registered.name, 'find_text');
  const controller = new AbortController();
  const execution = registered.execute({ query }, { signal: controller.signal });
  const rejected = assert.rejects(execution, { name: 'AbortError' });
  await setImmediate();
  assert.equal(gates.length, 8);
  assert.equal(receivedSignal, controller.signal);
  controller.abort();
  await rejected;
  for (const gate of gates) gate.resolve();
  await setImmediate();
  assert.equal(gates.length, 8);
  assert.equal(disposed, 8);
});

test('an ordinary search failure still sends the existing HTTP error', async () => {
  const request = mount({ listSessions: async () => { throw new Error('Listing failed'); } })();
  assert.deepEqual(await request.response, { status: 500, body: { error: 'search-failed', message: 'Listing failed' } });
});
