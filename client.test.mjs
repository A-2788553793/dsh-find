import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8');
const event = { preventDefault() {}, stopPropagation() {}, clientX: 30, clientY: 30 };
const tree = (...ids) => ({ workspaces: [{ workspaceId: 'workspace', sessions: ids.map((sessionId) => ({ sessionId })) }] });
const item = (sessionId, id) => ({ sessionId, id, name: id, kind: 'image', speaker: 'user', url: '/mock/' + id });
const flush = () => new Promise(setImmediate);

// Mount the actual slot with a small React facade and a fetch that deliberately
// delivers late responses even when aborted, so identity checks are exercised.
function mount({ IntersectionObserver, viewport = {}, storage, settings = false } = {}) {
  const requests = [];
  const fileTimers = new Map();
  const retryTimers = new Map();
  const revoked = [];
  const cleanups = [];
  let notifications = 0;
  let timerId = 0;
  let activeFiles = 0;
  let peakFiles = 0;
  const setTimer = (run, delay) => {
    const id = ++timerId;
    if (delay === 16) fileTimers.set(id, run);
    if ([250, 700, 1600].includes(delay)) retryTimers.set(id, run);
    return id;
  };
  const hooks = [];
  const effects = [];
  let hook = 0;
  let palette;
  let settingsSection;
  let plugin;
  let keydown;
  function useMemo(factory, deps) {
    const i = hook++;
    const previous = hooks[i];
    if (previous?.deps.length === deps.length && deps.every((value, index) => Object.is(value, previous.deps[index]))) {
      return previous.value;
    }
    const value = factory();
    hooks[i] = { deps, value };
    return value;
  }
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useMemo,
    useState(initial) {
      const box = useMemo(() => ({ value: initial }), []);
      return [box.value, (value) => { notifications++; box.value = value; }];
    },
    useEffect(fn, deps) {
      useMemo(() => { effects.push(fn); }, deps);
    },
    useRef: (initial) => useMemo(() => ({ current: initial }), []),
  };
  const fetch = (path, options = {}) => {
    if (path === '/dsh-find/settings' && !settings) return Promise.resolve({ ok: false });
    const url = new URL(path, 'http://test.local');
    return new Promise((resolve, reject) => {
      const key = url.pathname.slice('/dsh-find'.length);
      const isFile = key === '/files/session';
      if (isFile) peakFiles = Math.max(peakFiles, ++activeFiles);
      requests.push({
        key, options, id: url.searchParams.get('id'), signal: options.signal,
        resolve: (value) => { if (isFile) activeFiles--; resolve(value); },
        reject: (error) => { if (isFile) activeFiles--; reject(error); },
      });
    });
  };
  runInNewContext(source, {
    window: { __ModuleLoader__: { load: ({ factory }) => { plugin = factory(() => react); } }, localStorage: storage, innerWidth: 1200, innerHeight: 800, IntersectionObserver, setTimeout: setTimer, ...viewport },
    document: { addEventListener(name, listen) { if (name === 'keydown') keydown = listen; }, removeEventListener() {} },
    URL: { createObjectURL: (blob) => 'blob:' + blob.id, revokeObjectURL: (url) => revoked.push(url) },
    navigator: { language: 'en' }, fetch, AbortController, URLSearchParams, console, setTimeout: setTimer, clearTimeout: (id) => { fileTimers.delete(id); retryTimers.delete(id); },
  }, { filename: 'client.js' });
  plugin.apply({
    get() {},
    effect(fn, name) {
      if (name === 'dsh-find: ctrl+f capture' || name === 'dsh-find: request lifecycle') cleanups.push(fn());
    },
    slots: { inject: (name, fn) => fn(), register: ({ name }, component) => { if (name === 'shell.overlay') palette = component; if (name === 'settings.section') settingsSection = component; } },
  });
  function render() {
    hook = 0;
    const root = palette();
    for (const fn of effects.splice(0)) fn();
    return root;
  }
  render();
  keydown({ ...event, ctrlKey: true, key: 'f' });
  const find = (select) => nodes(render()).find(select);
  const byClass = (name) => (node) => node.props.className?.split(' ').includes(name);
  const byText = (type, label) => (node) => node.type === type && node.children.includes(label);
  const click = (select) => {
    const node = find(select);
    assert.ok(node, 'expected clickable element');
    assert.notEqual(node.props.disabled, true);
    node.props.onClick(event);
  };
  return {
    render, requests, find, click, byClass, retryTimers, revoked,
    open: () => keydown({ ...event, ctrlKey: true, key: 'f' }),
    settingsPanel() {
      hook = 2000;
      const root = settingsSection();
      for (const fn of effects.splice(0)) fn();
      return root;
    },
    advanceRetries() {
      for (const [id, run] of [...retryTimers]) { retryTimers.delete(id); run(); }
    },
    renderGrid(type, props, index) {
      hook = 1000 + index * 10;
      return type(props);
    },
    renderFileList(type, props, index = 0) {
      hook = 3000 + index * 20;
      return type(props);
    },
    unmountFileList(index = 0) {
      hooks.splice(3000 + index * 20, 20, ...Array(20));
    },
    filePanel: () => {
      const panel = find((node) => node.type.name === 'FilesPanel');
      return panel.type(panel.props);
    },
    fileMetrics: () => ({ notifications, activeFiles, peakFiles, timers: fileTimers.size }),
    publishFiles: () => {
      for (const [id, run] of [...fileTimers]) {
        fileTimers.delete(id);
        run();
      }
    },
    button: (label) => click(byText('button', label)),
    tab: (label) => click((node) => node.props.role === 'tab' && node.children.includes(label)),
    workspace: () => click(byClass('dsh-find-ws-head')),
    row: (id) => click((node) => byClass('dsh-find-session-row')(node) && node.props.title === id),
    state: (id) => {
      const row = find((node) => byClass('dsh-find-session-row')(node) && node.props.title === id);
      return nodes(row).find(byClass('dsh-find-session-state'))?.props['data-status'];
    },
    take(key, id = null) {
      const index = requests.findIndex((request) => request.key === key && request.id === id);
      assert.notEqual(index, -1, 'missing request: ' + key + ' ' + id);
      return requests.splice(index, 1)[0];
    },
    close: () => keydown({ ...event, key: 'Escape' }),
    dispose: () => cleanups.splice(0).reverse().forEach((cleanup) => cleanup()),
  };
}

function* walk(node) {
  if (Array.isArray(node)) {
    for (const child of node) yield* walk(child);
  } else if (node && typeof node === 'object') {
    yield node;
    if (node.type.name === 'MediaGrid') return yield* walk(node.type(node.props));
    for (const child of node.children || []) yield* walk(child);
  }
}
const nodes = (root) => [...walk(root)];
async function respond(request, data) {
  request.resolve({ ok: true, json: async () => data });
  await flush();
}
async function startMedia(ui, ...ids) {
  ui.tab('Images/Videos');
  await respond(ui.take('/media/tree'), tree(...ids));
}
async function startBatch(ui) {
  ui.button('Expand all');
  await flush();
  return ui.take('/media');
}

test('only the visible tab derives data and creates text hits; returning preserves order and filters', async () => {
  const ui = mount();
  const hit = (sessionId, channel, speaker, archived = false) => ({
    sessionId, channel, speaker, archived, workspaceTitle: 'Workspace', title: sessionId, seq: 1, snippet: 'keyword ' + sessionId, occurrences: 1,
  });
  const hits = [hit('archived', 'conversation', 'user', true), hit('thinking', 'thinking', 'assistant'), hit('message', 'conversation', 'user')];
  let textReads = 0;
  let mediaReads = 0;
  ui.find(ui.byClass('dsh-find-input')).props.onChange({ target: { value: 'keyword' } });
  ui.button('Find');
  await respond(ui.take('/search'), { get hits() { textReads++; return hits; }, totalHits: 3 });
  const highlights = () => nodes(ui.render()).filter((node) => node.type.name === 'Highlighted');
  assert.equal(filterControls(ui, 'Text').archive.props.checked, true);
  filterControls(ui, 'Text').archive.props.onChange({ target: { checked: false } });
  assert.deepEqual(highlights().map((node) => node.props.text), ['keyword thinking', 'keyword message', 'keyword archived']);
  const renderedHighlight = highlights()[0].type(highlights()[0].props);
  assert.ok(nodes(renderedHighlight).some((node) => node.type === 'mark' && node.children.includes('keyword')));
  ui.click((node) => node.props['data-speaker'] === 'user' && node.type === 'button');
  assert.deepEqual(highlights().map((node) => node.props.text), ['keyword thinking']);
  await startMedia(ui, 'image');
  const batch = await startBatch(ui);
  const media = { ...item('image', 'image.png'), get speaker() { mediaReads++; return 'user'; } };
  await respond(batch, { truncated: false, items: [media] });
  assert.ok(ui.find(ui.byClass('dsh-find-tile')));
  ui.tab('Files');
  textReads = mediaReads = 0;
  await flush();
  assert.equal(highlights().length, 0);
  assert.equal(textReads, 0);
  assert.equal(mediaReads, 0);
  ui.tab('Text');
  assert.deepEqual(highlights().map((node) => node.props.text), ['keyword thinking']);
  textReads = mediaReads = 0;
  ui.close();
  assert.equal(ui.render(), null);
  assert.equal(textReads, 0);
  assert.equal(mediaReads, 0);
});

test('truncated batch shows partial rows, keeps missing rows unread, and both can load fully', async () => {
  const ui = mount();
  await startMedia(ui, 'partial', 'missing', 'complete');
  ui.workspace();
  ui.row('complete');
  await respond(ui.take('/media/session', 'complete'), { items: [item('complete', 'kept.png')] });
  const batch = await startBatch(ui);
  await respond(batch, { truncated: true, items: [item('partial', 'first.png'), item('complete', 'older.png')] });
  assert.equal(ui.state('partial'), 'partial');
  assert.equal(ui.state('missing'), 'idle');
  assert.equal(ui.state('complete'), 'ready');
  assert.ok(ui.find((node) => node.props.title === 'kept.png'));
  assert.equal(ui.find((node) => node.props.title === 'older.png'), undefined);
  ui.row('partial');
  await respond(ui.take('/media/session', 'partial'), { items: [item('partial', 'first.png'), item('partial', 'second.png')] });
  ui.row('missing');
  await respond(ui.take('/media/session', 'missing'), { items: [] });
  assert.equal(ui.state('partial'), 'ready');
  assert.equal(ui.state('missing'), 'ready');
  assert.ok(ui.find((node) => node.props.title === 'second.png'));
  ui.row('partial');
  assert.equal(ui.find((node) => node.props.title === 'second.png'), undefined);
  ui.row('partial');
  assert.ok(ui.find((node) => node.props.title === 'second.png'));
  assert.equal(ui.requests.length, 0);
});

test('folding stops batch expansion without discarding manual loads or reopening a row', async () => {
  const ui = mount();
  await startMedia(ui, 'manual', 'batch');
  ui.workspace();
  ui.row('manual');
  const single = ui.take('/media/session', 'manual');
  const batch = await startBatch(ui);
  ui.button('Collapse all');
  assert.equal(batch.signal.aborted, true);
  assert.equal(single.signal.aborted, false);
  await respond(batch, { truncated: false, items: [item('batch', 'old.png')] });
  await respond(single, { items: [item('manual', 'manual.png')] });
  assert.equal(ui.find(ui.byClass('dsh-find-session-row')), undefined);
  ui.workspace();
  assert.equal(ui.state('batch'), 'idle');
  assert.equal(ui.state('manual'), 'ready');
  assert.equal(ui.find(ui.byClass('dsh-find-tile')), undefined);
  ui.row('manual');
  assert.ok(ui.find((node) => node.props.title === 'manual.png'));
  assert.equal(ui.requests.length, 0);
});

test('refresh aborts old reads and late batch/session JSON cannot replace new results', async () => {
  const ui = mount();
  await startMedia(ui, 'same', 'new');
  ui.workspace();
  ui.row('same');
  const oldSingle = ui.take('/media/session', 'same');
  const oldBatch = await startBatch(ui);
  let finishJson;
  oldSingle.resolve({ ok: true, json: () => new Promise((resolve) => { finishJson = resolve; }) });
  await flush();
  ui.button('Rescan');
  assert.equal(oldBatch.signal.aborted, true);
  assert.equal(oldSingle.signal.aborted, true);
  await respond(ui.take('/media/tree'), tree('same', 'new'));
  ui.workspace();
  ui.row('same');
  await respond(ui.take('/media/session', 'same'), { items: [item('same', 'fresh.png')] });
  finishJson({ items: [item('same', 'stale-single.png')] });
  await respond(oldBatch, { truncated: false, items: [item('new', 'stale-batch.png')] });
  assert.ok(ui.find((node) => node.props.title === 'fresh.png'));
  assert.equal(ui.find((node) => node.props.title?.startsWith('stale-')), undefined);
  assert.equal(ui.state('new'), 'idle');
});

test('expand while tree is loading shares that request; a failure clears busy and can retry', async () => {
  const ui = mount();
  ui.tab('Images/Videos');
  const pending = ui.take('/media/tree');
  ui.button('Expand all');
  assert.equal(ui.requests.length, 0);
  pending.reject(new Error('mock network error'));
  await flush();
  assert.ok(ui.find(ui.byClass('dsh-find-error')));
  ui.button('Expand all');
  await respond(ui.take('/media/tree'), tree('empty', 'picture'));
  await respond(ui.take('/media'), { truncated: false, items: [item('picture', 'visible.png')] });
  assert.equal(ui.state('empty'), 'ready');
  assert.ok(ui.find((node) => node.props.title === 'visible.png'));
});

test('folding while the outline is pending prevents a later batch scan', async () => {
  const ui = mount();
  ui.tab('Images/Videos');
  const pending = ui.take('/media/tree');
  ui.button('Expand all');
  ui.button('Collapse all');
  assert.equal(pending.signal.aborted, false);
  await respond(pending, tree('still-folded'));
  assert.equal(ui.requests.length, 0);
  assert.equal(ui.find(ui.byClass('dsh-find-session-row')), undefined);
  const batch = await startBatch(ui);
  await respond(batch, { truncated: false, items: [] });
  assert.equal(ui.state('still-folded'), 'ready');
});

test('newer manual reads and deletes win over in-flight batch results', async () => {
  const ui = mount();
  await startMedia(ui, 'deleteFrom', 'manual', 'other');
  ui.workspace();
  ui.row('deleteFrom');
  const gone = item('deleteFrom', 'gone.png');
  await respond(ui.take('/media/session', 'deleteFrom'), { items: [gone] });
  const batch = await startBatch(ui);
  ui.row('manual');
  const manual = ui.take('/media/session', 'manual');
  ui.find((node) => node.props.title === 'gone.png').props.onContextMenu(event);
  ui.button('Move to recovery folder');
  ui.button('Confirm move');
  await respond(ui.take('/media/delete', 'gone.png'), { ok: true, trashPath: 'E:/outputs/.dsh-find-trash/recovery/gone.png' });
  assert.ok(ui.find(ui.byClass('dsh-find-notice')).children.includes('Moved to recovery folder: E:/outputs/.dsh-find-trash/recovery/gone.png'));
  await respond(batch, { truncated: false, items: [gone, { ...gone, sessionId: 'other' }, item('manual', 'old.png')] });
  assert.equal(ui.state('manual'), 'loading');
  await respond(manual, { items: [{ ...gone, sessionId: 'manual' }, item('manual', 'fresh.png')] });
  assert.ok(ui.find((node) => node.props.title === 'fresh.png'));
  assert.equal(ui.find((node) => node.props.title === 'gone.png' || node.props.title === 'old.png'), undefined);
});

const filePanelClick = (ui, select) => {
  const button = nodes(ui.filePanel()).find((node) => node.type === 'button' && select(node));
  assert.ok(button, 'expected file panel button');
  assert.notEqual(button.props.disabled, true);
  button.props.onClick(event);
};
const fileButton = (ui, label) => filePanelClick(ui, (node) => node.children.includes(label));
const fileRow = (ui, id) => filePanelClick(ui, (node) =>
  ui.byClass('dsh-find-session-row')(node) && nodes(node).some((child) =>
    ui.byClass('dsh-find-session-title')(child) && child.children.includes(id)));
const fileWorkspace = (ui) => filePanelClick(ui, ui.byClass('dsh-find-ws-head'));
const fileState = (ui, id) => ui.find((node) => node.type.name === 'FilesPanel').props.files.sessions.get(id);
const filePayload = (id) => ({ items: [
  { id, name: id + '.txt', speaker: 'user', kind: 'file', canReveal: true },
], truncated: false });

async function startFiles(ui, ...ids) {
  ui.tab('Files');
  await respond(ui.take('/media/tree'), tree(...ids));
}

test('file bulk load shares four slots with manual reads and retries, with manual priority', async () => {
  const ui = mount();
  await startFiles(ui, ...Array.from({ length: 10 }, (_, i) => 's' + i));
  fileWorkspace(ui);
  fileRow(ui, 's0');
  const initial = ui.take('/files/session', 's0');
  fileButton(ui, 'Expand all');
  assert.deepEqual(ui.requests.map(({ id }) => id), ['s1', 's2', 's3']);
  fileRow(ui, 's9');
  fileRow(ui, 's9');
  assert.equal(ui.fileMetrics().activeFiles, 4);
  initial.reject(new Error('mock failed file read'));
  await flush();
  assert.equal(ui.requests.at(-1).id, 's9');
  ui.publishFiles();
  assert.equal(fileState(ui, 's0').status, 'error');
  fileButton(ui, 'Retry');
  assert.equal(ui.requests.length, 4);
  await respond(ui.take('/files/session', 's1'), filePayload('s1'));
  assert.equal(ui.requests.at(-1).id, 's0');
  fileButton(ui, 'Collapse all');
  for (const request of ui.requests.splice(0)) request.resolve({ ok: true, json: async () => filePayload(request.id) });
  await flush();
  ui.publishFiles();
  assert.equal(ui.requests.length, 0);
  assert.equal(fileState(ui, 's0').status, 'ready');
  assert.equal(fileState(ui, 's9').status, 'ready');
  assert.equal(fileState(ui, 's4'), undefined);
  assert.equal(ui.fileMetrics().peakFiles, 4);
});

test('file rescan aborts old reads and shares their slots until they settle', async () => {
  const ui = mount();
  await startFiles(ui, 'same', 'old1', 'old2', 'old3', 'old4');
  fileButton(ui, 'Expand all');
  const old = ui.requests.splice(0);
  assert.equal(old.length, 4);
  fileButton(ui, 'Rescan');
  assert.ok(old.every((request) => request.signal.aborted));
  await respond(ui.take('/media/tree'), tree('same'));
  fileWorkspace(ui);
  fileRow(ui, 'same');
  assert.equal(ui.requests.length, 0);
  await respond(old.shift(), filePayload('stale'));
  await respond(ui.take('/files/session', 'same'), filePayload('fresh'));
  for (const request of old) request.resolve({ ok: true, json: async () => filePayload('stale') });
  await flush();
  ui.publishFiles();
  assert.equal(fileState(ui, 'same').items[0].id, 'fresh');
  assert.equal(fileState(ui, 'old1'), undefined);
  assert.equal(ui.requests.length, 0);
  assert.equal(ui.fileMetrics().peakFiles, 4);
});

test('1,000 file reads publish one snapshot per group instead of per request', async () => {
  const ui = mount();
  const ids = Array.from({ length: 1000 }, (_, i) => 's' + i);
  await startFiles(ui, ...ids);
  const before = ui.fileMetrics().notifications;
  fileButton(ui, 'Expand all');
  let loaded = 0;
  const readIds = [];
  while (loaded < ids.length) {
    const group = ui.requests.splice(0);
    assert.equal(group.length, 4);
    for (const request of group) {
      readIds.push(request.id);
      request.resolve({ ok: true, json: async () => filePayload(request.id) });
    }
    await flush();
    assert.equal(ui.fileMetrics().timers, 1);
    ui.publishFiles();
    loaded += group.length;
  }
  assert.deepEqual(readIds, ids);
  assert.equal(ui.fileMetrics().peakFiles, 4);
  assert.equal(ui.fileMetrics().notifications - before, 251);
  assert.equal(fileState(ui, 's0').status, 'ready');
  assert.equal(fileState(ui, 's999').status, 'ready');
});

test('video tiles share a scroller observer, defer src, and retain immediate playback on click', async () => {
  const observers = [];
  class IntersectionObserver {
    constructor(notify, options) {
      this.notify = (target, isIntersecting) => notify([{ target, isIntersecting }]);
      this.options = options;
      this.targets = new Set();
      observers.push(this);
    }
    observe(target) { this.targets.add(target); }
    unobserve(target) { this.targets.delete(target); }
  }
  const ui = mount({ IntersectionObserver });
  await startMedia(ui, 'videos');
  const batch = await startBatch(ui);
  await respond(batch, { truncated: false, items: ['first', 'second', 'third'].map((id) => ({
    ...item('videos', id), kind: 'video',
  })) });
  const thumbnails = nodes(ui.render()).filter((node) => node.type.name === 'VideoThumbnail');
  const root = {};
  const videos = thumbnails.map(({ type, props }) => {
    const element = type(props);
    assert.equal(element.props.src, undefined);
    const attrs = new Map();
    const video = {
      attrs,
      closest: (selector) => { assert.equal(selector, '.dsh-find-media-body'); return root; },
      setAttribute: (key, value) => attrs.set(key, value),
      hasAttribute: (key) => attrs.has(key),
      removeAttribute: (key) => attrs.delete(key),
      load: () => { video.unloaded = true; },
    };
    element.props.ref(video);
    return { video, ref: element.props.ref };
  });
  assert.equal(videos.length, 3);
  assert.equal(observers.length, 1);
  const [observer] = observers;
  const [first, second, third] = videos;
  assert.equal(observer.options.root, root);
  assert.ok(videos.every(({ video }) => !video.attrs.has('src')));
  observer.notify(first.video, true);
  observer.notify(second.video, false);
  assert.equal(first.video.attrs.get('src'), '/mock/first');
  assert.equal(second.video.attrs.has('src'), false);
  ui.click((node) => ui.byClass('dsh-find-tile')(node) && node.props.title === 'second');
  const preview = ui.find(ui.byClass('dsh-find-preview-media'));
  assert.equal(preview.props.src, '/mock/second');
  assert.equal(preview.props.controls, true);
  assert.equal(preview.props.autoPlay, true);
  third.ref(null);
  observer.notify(third.video, true);
  assert.equal(observer.targets.has(third.video), false);
  assert.equal(third.video.attrs.has('src'), false);
  first.ref(null);
  assert.equal(first.video.attrs.has('src'), false);
  assert.equal(first.video.unloaded, true);
});

test('image requests prioritize onscreen tiles, recover from busy, and preserve original previews', async () => {
  let notify;
  const targets = new Set();
  class IntersectionObserver {
    constructor(callback, options) {
      assert.equal(options.rootMargin, '160px 0px');
      notify = (entries) => callback(entries);
    }
    observe(node) { targets.add(node); }
    unobserve(node) { targets.delete(node); }
  }
  const ui = mount({ IntersectionObserver });
  await startMedia(ui, 'images');
  const ids = ['prefetch', 'att:abc', 'file:E:/图片/白 云.png', 'visible-c', 'visible-d', 'visible-e', 'far'];
  await respond(await startBatch(ui), { items: ids.map((id) => item('images', id)) });
  const root = { getBoundingClientRect: () => ({ top: 50 }), clientTop: 0, clientHeight: 640 };
  const images = nodes(ui.render()).filter((node) => node.type.name === 'ImageThumbnail').map(({ type, props }, i) => {
    const { props: img } = type(props);
    assert.equal(img.src, undefined);
    assert.equal(img.decoding, 'async');
    const attrs = new Map();
    const top = i === 0 ? 760 : i === 6 ? 1500 : 70;
    const node = { closest: () => root, getBoundingClientRect: () => ({ top, bottom: top + 100 }),
      setAttribute: (key, value) => attrs.set(key, value), removeAttribute: (key) => attrs.delete(key) };
    img.ref(node);
    return { node, attrs, img };
  });
  notify(images.map(({ node }, i) => ({ target: node, isIntersecting: i !== 6 })));
  await flush();
  const thumbnail = '/media/thumbnail';
  assert.deepEqual(ui.requests.map(r => r.id), ids.slice(1, 5));
  const busy = ui.take(thumbnail, ids[1]);
  busy.resolve({ ok: false, status: 503, json: async () => ({ error: 'thumbnail-busy' }) });
  await flush();
  assert.equal(ui.retryTimers.size, 1);
  assert.equal(ui.requests.at(-1).id, ids[5]);
  const missing = ui.take(thumbnail, ids[2]);
  missing.resolve({ ok: false, status: 404 });
  await flush();
  assert.equal(ui.retryTimers.size, 1);
  assert.equal(ui.requests.at(-1).id, ids[0]);
  const removed = ui.take(thumbnail, ids[3]);
  images[3].img.ref(null);
  assert.equal(removed.signal.aborted, true);
  removed.resolve({ ok: true, blob: async () => ({ id: 'removed' }) });
  await flush();
  assert.equal(images[3].attrs.has('src'), false);
  const leaving = ui.take(thumbnail, ids[4]);
  notify([{ target: images[4].node, isIntersecting: false }]);
  assert.equal(leaving.signal.aborted, true);
  notify([{ target: images[4].node, isIntersecting: true }]);
  leaving.resolve({ ok: true, blob: async () => ({ id: 'left' }) });
  await flush();
  assert.equal(images[4].attrs.has('src'), false);
  const returned = ui.take(thumbnail, ids[4]);
  assert.equal(returned.signal.aborted, false);
  returned.resolve({ ok: false, status: 503, json: async () => ({ error: 'thumbnail-decoder-unavailable' }) });
  await flush();
  assert.equal(ui.retryTimers.size, 1);
  assert.equal(images[4].attrs.has('data-failed'), true);
  assert.ok(ui.find(ui.byClass('dsh-find-thumbnail-unavailable')).children.includes('Thumbnail unavailable; click to view the original'));
  ui.advanceRetries();
  await flush();
  const recovered = ui.take(thumbnail, ids[1]);
  recovered.resolve({ ok: true, blob: async () => ({ id: 'recovered' }) });
  await flush();
  assert.equal(images[1].attrs.get('src'), 'blob:recovered');
  images[1].img.onLoad({ currentTarget: images[1].node });
  assert.equal(images[1].attrs.has('data-ready'), true);
  for (let retry = 0; retry <= 3; retry++) {
    const transient = ui.take(thumbnail, ids[5]);
    transient.resolve({ ok: false, status: 504 });
    await flush();
    assert.equal(ui.retryTimers.size, retry < 3 ? 1 : 0);
    ui.advanceRetries();
    await flush();
  }
  ui.click((node) => ui.byClass('dsh-find-tile')(node) && node.props.title === ids[2]);
  assert.equal(ui.find(ui.byClass('dsh-find-preview-media')).props.src, '/mock/' + ids[2]);
  for (const { img } of images) img.ref(null);
  assert.deepEqual(ui.revoked, ['blob:recovered']);
  assert.equal(targets.size, 0);
  assert.equal(ui.retryTimers.size, 0);
});

test('media row window keeps fixed space, mounts successive groups, resizes, and opens originals', async () => {
  let frame;
  let scroll;
  let disconnects = 0;
  let resize;
  let offset = 0;
  let width = 544;
  const root = {
    clientTop: 0, clientHeight: 200,
    getBoundingClientRect: () => ({ top: 40 }),
    addEventListener(name, listener) { assert.equal(name, 'scroll'); scroll = listener; },
    removeEventListener(name, listener) { assert.equal(listener, scroll); scroll = undefined; },
  };
  const ui = mount({ viewport: {
    ResizeObserver: class {
      constructor(callback) { assert.equal(resize, undefined); resize = callback; }
      observe() {} unobserve() {} disconnect() { disconnects++; }
    },
    requestAnimationFrame(callback) { assert.equal(frame, undefined); frame = callback; return 1; },
    cancelAnimationFrame() { frame = undefined; },
  } });
  await startMedia(ui, 'first', 'second');
  await respond(await startBatch(ui), { items: [
    ...Array.from({length: 400}, (_, i) => item('first', 'a' + i)),
    ...Array.from({length: 400}, (_, i) => item('second', 'b' + i)),
  ] });
  // Isolate component hook slots, just as React gives each mounted grid its own state.
  const groups = ui.render().children;
  const raw = [];
  function collect(node) {
    if (Array.isArray(node)) return node.forEach(collect);
    if (!node || typeof node !== 'object') return;
    if (node.type.name === 'MediaGrid') raw.push(node);
    else collect(node.children);
  }
  collect(groups);
  assert.equal(raw.length, 2);
  const before = raw.map(({ type, props }, i) => ui.renderGrid(type, props, i));
  assert.ok(before.every(grid => grid.children.flat().length === 0));
  const nodes = [0, 10300].map(top => ({
    closest: () => root, get clientWidth() { return width; },
    getBoundingClientRect: () => ({ top: 40 + top - offset }),
  }));
  before.forEach((grid, index) => grid.props.ref(nodes[index]));
  const flushFrame = () => { const callback = frame; frame = undefined; callback(); };
  const read = (index) => ui.renderGrid(raw[index].type, raw[index].props, index);
  const titles = (grid) => grid.children.flat().map(tile => tile.props.title);
  flushFrame();
  const height = read(0).props.style.height;
  assert.ok(titles(read(0)).includes('a0'));
  assert.ok(titles(read(0)).length < 30);
  assert.deepEqual(titles(read(1)), []);
  offset = 5000;
  scroll(); scroll(); flushFrame();
  assert.ok(titles(read(0)).some(title => title === 'a200'));
  assert.equal(titles(read(0)).includes('a0'), false);
  assert.equal(read(0).props.style.height, height);
  read(0).children.flat()[0].props.onClick();
  assert.equal(ui.find(ui.byClass('dsh-find-preview-media')).props.src, '/mock/' + titles(read(0))[0]);
  offset = 10310;
  scroll(); flushFrame();
  assert.ok(titles(read(1)).includes('b0'));
  width = 414;
  resize(); flushFrame();
  assert.match(read(1).props.style.gridTemplateColumns, /repeat\(3,/);
  assert.ok(read(1).props.style.height > height);
  before.forEach(grid => grid.props.ref(null));
  assert.equal(disconnects, 1);
  assert.equal(scroll, undefined);
  assert.equal(frame, undefined);
});


test('archive and speaker filters remain independent across all three tabs', () => {
  const ui = mount();
  const tabs = ['Text', 'Images/Videos', 'Files'];
  const expected = tabs.map((_, i) => ({ archived: true, speakers: Object.fromEntries(
    (i === 0 ? ['user', 'assistant', 'tool', 'system'] : ['user', 'assistant']).map(key => [key, true]),
  ) }));
  const view = (i) => {
    ui.tab(tabs[i]);
    return nodes(i === 2 ? ui.filePanel() : ui.render());
  };
  const archive = (all) => {
    const label = all.find(node => node.type === 'label' && nodes(node).some(child => child.children?.includes('Hide archived')));
    return nodes(label).find(node => node.type === 'input');
  };
  const chip = (all, key) => all.find(node => node.type === 'button' && node.props['data-speaker'] === key);
  const verify = () => {
    for (let i = 0; i < tabs.length; i++) {
      const all = view(i);
      assert.equal(archive(all).props.checked, expected[i].archived, tabs[i] + ' archive');
      for (const [key, enabled] of Object.entries(expected[i].speakers)) {
        assert.equal(chip(all, key).props['data-on'], String(enabled), tabs[i] + ' ' + key);
      }
    }
  };
  verify();
  for (const enabled of [false, true]) {
    for (let i = 0; i < tabs.length; i++) {
      archive(view(i)).props.onChange({ target: { checked: enabled } });
      expected[i].archived = enabled;
      verify();
    }
  }
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < tabs.length; i++) {
      for (const key of Object.keys(expected[i].speakers)) {
        chip(view(i), key).props.onClick(event);
        expected[i].speakers[key] = !expected[i].speakers[key];
        verify();
      }
    }
  }
});


test('media archive filter updates items and sessions independently of text filter', async () => {
  const ui = mount();
  const archive = () => ui.find(node => node.type === 'input' && node.props.type === 'checkbox');
  archive().props.onChange({ target: { checked: true } });
  ui.tab('Images/Videos');
  archive().props.onChange({ target: { checked: false } });
  const data = tree('active', 'archived');
  data.workspaces[0].sessions[1].archived = true;
  await respond(ui.take('/media/tree'), data);
  await respond(await startBatch(ui), { truncated: false, items: [
    item('active', 'active.png'), { ...item('archived', 'archived.png'), archived: true },
  ] });
  const tiles = () => nodes(ui.render()).filter(ui.byClass('dsh-find-tile')).map(node => node.props.title);
  const rows = () => nodes(ui.render()).filter(ui.byClass('dsh-find-session-row'));
  assert.equal(archive().props.checked, false);
  assert.deepEqual(tiles(), ['active.png', 'archived.png']);
  assert.equal(rows().length, 2);
  archive().props.onChange({ target: { checked: true } });
  assert.deepEqual(tiles(), ['active.png']);
  assert.equal(rows().length, 1);
  archive().props.onChange({ target: { checked: false } });
  assert.deepEqual(tiles(), ['active.png', 'archived.png']);
  ui.tab('Text');
  assert.equal(archive().props.checked, true);
});


const filterStorageKey = 'dsh-find.filters.v1';
function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
}
function filterControls(ui, tab) {
  ui.tab(tab);
  const all = nodes(tab === 'Files' ? ui.filePanel() : ui.render());
  const label = all.find(node => node.type === 'label' && nodes(node).some(child => child.children?.includes('Hide archived')));
  return {
    archive: nodes(label).find(node => node.type === 'input'),
    speaker: key => all.find(node => node.type === 'button' && node.props['data-speaker'] === key),
  };
}
// Existing saved preferences deliberately differ from the first-install defaults.
const savedFilters = () => Object.fromEntries(['text', 'media', 'files'].map(tab => [tab, {
  hideArchived: false,
  ...(tab === 'files' ? { hideMedia: false } : {}),
  speakers: Object.fromEntries((tab === 'text' ? ['user', 'assistant', 'tool', 'system'] : ['user', 'assistant']).map(key => [key, true])),
}]));

test('all tab preferences restore independently in a fresh client and remember re-enabled buttons', async () => {
  const storage = memoryStorage();
  const first = mount({ storage });
  for (const [tab, speaker] of [['Text', 'tool'], ['Images/Videos', 'user'], ['Files', 'assistant']]) {
    const controls = filterControls(first, tab);
    controls.archive.props.onChange({ target: { checked: tab !== 'Images/Videos' } });
    controls.speaker(speaker).props.onClick(event);
  }
  await flush();
  const second = mount({ storage });
  for (const [tab, disabled] of [['Text', 'tool'], ['Images/Videos', 'user'], ['Files', 'assistant']]) {
    const controls = filterControls(second, tab);
    assert.equal(controls.archive.props.checked, tab !== 'Images/Videos');
    for (const speaker of tab === 'Text' ? ['user', 'assistant', 'tool', 'system'] : ['user', 'assistant']) {
      assert.equal(controls.speaker(speaker).props['data-on'], String(speaker !== disabled), tab + ' ' + speaker);
    }
    controls.archive.props.onChange({ target: { checked: false } });
    controls.speaker(disabled).props.onClick(event);
  }
  const third = mount({ storage });
  for (const tab of ['Text', 'Images/Videos', 'Files']) {
    const controls = filterControls(third, tab);
    assert.equal(controls.archive.props.checked, false);
    for (const speaker of tab === 'Text' ? ['user', 'assistant', 'tool', 'system'] : ['user', 'assistant']) {
      assert.equal(controls.speaker(speaker).props['data-on'], 'true');
    }
  }
});

test('Host settings restore without browser storage and do not trigger a redundant save', async () => {
  const ui = mount({ settings: true });
  const filters = savedFilters();
  filters.text.hideArchived = true;
  filters.media.speakers.user = false;
  filters.files.speakers.assistant = false;
  await respond(ui.take('/settings'), { ok: true, saved: true, theme: 'dark', filters });
  assert.equal(filterControls(ui, 'Text').archive.props.checked, true);
  assert.equal(filterControls(ui, 'Images/Videos').speaker('user').props['data-on'], 'false');
  assert.equal(filterControls(ui, 'Files').speaker('assistant').props['data-on'], 'false');
  assert.equal(ui.requests.some(request => request.key === '/settings'), false);
});

test('late Host load preserves fresh clicks and rapid changes save serially', async () => {
  const storage = memoryStorage();
  const ui = mount({ storage, settings: true });
  filterControls(ui, 'Text').speaker('user').props.onClick(event);
  const filters = savedFilters();
  filters.files.hideArchived = true;
  await respond(ui.take('/settings'), { ok: true, saved: true, theme: 'auto', filters });
  assert.equal(filterControls(ui, 'Text').speaker('user').props['data-on'], 'false');
  assert.equal(filterControls(ui, 'Files').archive.props.checked, true);
  const first = ui.take('/settings');
  assert.deepEqual(JSON.parse(first.options.body), { filters: { text: { speakers: { user: false } } } });
  assert.equal(first.options.keepalive, true);
  filterControls(ui, 'Text').speaker('user').props.onClick(event);
  filterControls(ui, 'Images/Videos').archive.props.onChange({ target: { checked: true } });
  assert.equal(ui.requests.some(request => request.key === '/settings'), false);
  const mirrored = JSON.parse(storage.getItem(filterStorageKey));
  assert.deepEqual(mirrored.pending, { text: { speakers: { user: true } }, media: { hideArchived: true } });
  await respond(first, { ok: true, filters });
  const second = ui.take('/settings');
  assert.deepEqual(JSON.parse(second.options.body), { filters: mirrored.pending });
  await respond(second, { ok: true, filters });
  assert.deepEqual(JSON.parse(storage.getItem(filterStorageKey)).pending, {});
  assert.equal(filterControls(ui, 'Text').speaker('user').props['data-on'], 'true');
  assert.equal(filterControls(ui, 'Images/Videos').archive.props.checked, true);
});

test('closing during a save keeps both in-flight and later changes for the next client', async () => {
  const storage = memoryStorage();
  const ui = mount({ storage, settings: true });
  const filters = savedFilters();
  await respond(ui.take('/settings'), { ok: true, saved: true, theme: 'auto', filters });
  filterControls(ui, 'Text').speaker('system').props.onClick(event);
  const first = ui.take('/settings');
  filterControls(ui, 'Files').archive.props.onChange({ target: { checked: true } });
  const expected = { text: { speakers: { system: false } }, files: { hideArchived: true } };
  assert.deepEqual(JSON.parse(storage.getItem(filterStorageKey)).pending, expected);
  const reopened = mount({ storage, settings: true });
  await respond(reopened.take('/settings'), { ok: true, saved: true, theme: 'auto', filters });
  assert.deepEqual(JSON.parse(reopened.take('/settings').options.body), { filters: expected });
  assert.equal(filterControls(reopened, 'Text').speaker('system').props['data-on'], 'false');
  assert.equal(filterControls(reopened, 'Files').archive.props.checked, true);
  first.resolve({ ok: false, json: async () => ({ ok: false }) });
  await flush();
  assert.deepEqual(JSON.parse(storage.getItem(filterStorageKey)).pending, expected);
});

test('corrupt or blocked local storage leaves defaults and an older Host never receives filter writes', async () => {
  for (const storage of [memoryStorage({ [filterStorageKey]: '{bad json' }), {
    getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); },
  }]) {
    const ui = mount({ storage, settings: true });
    await respond(ui.take('/settings'), { ok: true, saved: true, theme: 'auto' });
    assert.equal(filterControls(ui, 'Text').archive.props.checked, true);
    filterControls(ui, 'Text').speaker('user').props.onClick(event);
    assert.equal(ui.requests.some(request => request.key === '/settings'), false);
    assert.equal(filterControls(ui, 'Images/Videos').speaker('user').props['data-on'], 'true');
  }
});


test('failed Host save survives a restart and retries without resetting other tabs', async () => {
  const storage = memoryStorage();
  const filters = savedFilters();
  filters.media.speakers.assistant = false;
  const ui = mount({ storage, settings: true });
  await respond(ui.take('/settings'), { ok: true, saved: true, theme: 'auto', filters });
  filterControls(ui, 'Text').archive.props.onChange({ target: { checked: true } });
  const failed = ui.take('/settings');
  failed.resolve({ ok: false, json: async () => ({ ok: false }) });
  await flush();
  const reopened = mount({ storage, settings: true });
  await respond(reopened.take('/settings'), { ok: true, saved: true, theme: 'auto', filters });
  assert.equal(filterControls(reopened, 'Text').archive.props.checked, true);
  assert.equal(filterControls(reopened, 'Images/Videos').speaker('assistant').props['data-on'], 'false');
  const retry = reopened.take('/settings');
  assert.deepEqual(JSON.parse(retry.options.body), { filters: { text: { hideArchived: true } } });
  await respond(retry, { ok: true, filters });
  assert.deepEqual(JSON.parse(storage.getItem(filterStorageKey)).pending, {});
});


test('settings page and palette share one load and cannot replay stale filters after a save', async () => {
  const ui = mount({ storage: memoryStorage(), settings: true });
  ui.settingsPanel();
  ui.close();
  ui.open();
  assert.equal(ui.requests.filter(request => request.key === '/settings').length, 1);
  await respond(ui.take('/settings'), { ok: true, saved: true, theme: 'auto', filters: savedFilters() });
  filterControls(ui, 'Text').speaker('user').props.onClick(event);
  await respond(ui.take('/settings'), { ok: true, filters: savedFilters() });
  ui.settingsPanel();
  ui.close();
  ui.open();
  await flush();
  assert.equal(ui.requests.some(request => request.key === '/settings'), false);
  assert.equal(filterControls(ui, 'Text').speaker('user').props['data-on'], 'false');
});

test('reopening retries a failed initial load without losing choices made while offline', async () => {
  const ui = mount({ storage: memoryStorage(), settings: true });
  ui.take('/settings').reject(new Error('offline'));
  await flush();
  filterControls(ui, 'Text').archive.props.onChange({ target: { checked: false } });
  ui.close();
  ui.open();
  const staleFilters = savedFilters();
  staleFilters.text.hideArchived = true;
  await respond(ui.take('/settings'), { ok: true, saved: true, theme: 'auto', filters: staleFilters });
  assert.equal(filterControls(ui, 'Text').archive.props.checked, false);
  const save = ui.take('/settings');
  assert.deepEqual(JSON.parse(save.options.body), { filters: { text: { hideArchived: false } } });
  await respond(save, { ok: true, filters: savedFilters() });
});


test('Host load retry does not restore stale local values when local writes fail', async () => {
  const storage = { getItem: key => key === filterStorageKey ? JSON.stringify({ filters: savedFilters(), pending: {} }) : null,
    setItem() { throw new Error('quota'); } };
  const ui = mount({ storage, settings: true });
  ui.take('/settings').reject(new Error('offline'));
  await flush();
  filterControls(ui, 'Text').speaker('tool').props.onClick(event);
  ui.close();
  ui.open();
  await respond(ui.take('/settings'), { ok: true, saved: true, theme: 'auto', filters: savedFilters() });
  assert.equal(filterControls(ui, 'Text').speaker('tool').props['data-on'], 'false');
  const save = ui.take('/settings');
  assert.deepEqual(JSON.parse(save.options.body), { filters: { text: { speakers: { tool: false } } } });
  await respond(save, { ok: true, filters: savedFilters() });
});

test('reopening retries a failed POST even when the successful settings load is cached', async () => {
  const ui = mount({ storage: memoryStorage(), settings: true });
  await respond(ui.take('/settings'), { ok: true, saved: true, theme: 'auto', filters: savedFilters() });
  filterControls(ui, 'Files').archive.props.onChange({ target: { checked: true } });
  ui.take('/settings').reject(new Error('offline'));
  await flush();
  ui.close();
  ui.open();
  await flush();
  const retry = ui.take('/settings');
  assert.equal(retry.options.method, 'POST');
  assert.deepEqual(JSON.parse(retry.options.body), { filters: { files: { hideArchived: true } } });
  await respond(retry, { ok: true, filters: savedFilters() });
  assert.equal(filterControls(ui, 'Files').archive.props.checked, true);
});


test('file hide-media preference restores locally and from Host without changing other filters', async () => {
  const storage = memoryStorage();
  const hideMedia = (ui) => {
    ui.tab('Files');
    const label = nodes(ui.filePanel()).find(node => node.type === 'label' && nodes(node).some(child => child.children?.includes('Hide Images/Videos')));
    return nodes(label).find(node => node.type === 'input');
  };
  const ui = mount({ storage, settings: true });
  // An explicitly saved false must override the new checked default.
  await respond(ui.take('/settings'), { ok: true, saved: true, theme: 'auto', filters: savedFilters() });
  assert.equal(hideMedia(ui).props.checked, false);
  hideMedia(ui).props.onChange({ target: { checked: true } });
  const save = ui.take('/settings');
  assert.deepEqual(JSON.parse(save.options.body), { filters: { files: { hideMedia: true } } });
  const filters = savedFilters();
  filters.files.hideMedia = true;
  await respond(save, { ok: true, filters });
  const localReload = mount({ storage });
  assert.equal(hideMedia(localReload).props.checked, true);
  const hostReload = mount({ settings: true });
  await respond(hostReload.take('/settings'), { ok: true, saved: true, theme: 'auto', filters });
  assert.equal(hideMedia(hostReload).props.checked, true);
  for (const tab of ['Text', 'Images/Videos', 'Files']) {
    const controls = filterControls(hostReload, tab);
    assert.equal(controls.archive.props.checked, false);
    assert.equal(controls.speaker('user').props['data-on'], 'true');
    assert.equal(controls.speaker('assistant').props['data-on'], 'true');
  }
  hideMedia(localReload).props.onChange({ target: { checked: false } });
  assert.equal(hideMedia(mount({ storage })).props.checked, false);
  hideMedia(hostReload).props.onChange({ target: { checked: false } });
  const reset = hostReload.take('/settings');
  assert.deepEqual(JSON.parse(reset.options.body), { filters: { files: { hideMedia: false } } });
  filters.files.hideMedia = false;
  await respond(reset, { ok: true, filters });
});


test('first install checks all hide filters before and after settings load', async () => {
  const ui = mount({ storage: memoryStorage(), settings: true });
  const verify = () => {
    for (const tab of ['Text', 'Images/Videos', 'Files']) {
      assert.equal(filterControls(ui, tab).archive.props.checked, true, tab);
    }
    const label = nodes(ui.filePanel()).find(node => node.type === 'label' && nodes(node).some(child => child.children?.includes('Hide Images/Videos')));
    assert.equal(nodes(label).find(node => node.type === 'input').props.checked, true);
  };
  verify();
  const filters = savedFilters();
  for (const row of Object.values(filters)) row.hideArchived = true;
  filters.files.hideMedia = true;
  await respond(ui.take('/settings'), { ok: true, saved: false, theme: 'auto', filters });
  verify();
  assert.equal(ui.requests.some(request => request.key === '/settings'), false);
});

test('saved unchecked filters override defaults in local storage and Host settings', async () => {
  const filters = savedFilters();
  const storage = memoryStorage({ [filterStorageKey]: JSON.stringify({ filters, pending: {} }) });
  const local = mount({ storage });
  const host = mount({ settings: true });
  await respond(host.take('/settings'), { ok: true, saved: true, theme: 'auto', filters });
  for (const ui of [local, host]) {
    for (const tab of ['Text', 'Images/Videos', 'Files']) {
      assert.equal(filterControls(ui, tab).archive.props.checked, false, tab);
    }
    const label = nodes(ui.filePanel()).find(node => node.type === 'label' && nodes(node).some(child => child.children?.includes('Hide Images/Videos')));
    assert.equal(nodes(label).find(node => node.type === 'input').props.checked, false);
  }
});

function themeCards(ui) {
  return nodes(ui.settingsPanel()).filter(node => node.props.className === 'df-theme-card');
}
const themeChoice = ui => themeCards(ui).find(node => node.props['data-active'] === 'true').props.key;
const clickTheme = (ui, value) => themeCards(ui).find(node => node.props.key === value).props.onClick();

test('theme writes serialize and coalesce clicks without replaying old success', async () => {
  const storage = memoryStorage();
  const ui = mount({ settings: true, storage });
  await respond(ui.take('/settings'), { ok: true, saved: true, theme: 'auto' });
  clickTheme(ui, 'dark');
  const first = ui.take('/settings');
  clickTheme(ui, 'auto');
  clickTheme(ui, 'light');
  assert.equal(ui.requests.length, 0);
  assert.equal(themeChoice(ui), 'light');
  await respond(first, { ok: true, theme: 'dark' });
  assert.equal(themeChoice(ui), 'light');
  const last = ui.take('/settings');
  assert.deepEqual(JSON.parse(last.options.body), { theme: 'light' });
  await respond(last, { ok: true, theme: 'light' });
  assert.equal(themeChoice(ui), 'light');
  assert.equal(storage.getItem('dsh-find.theme'), 'light');
  assert.equal(ui.requests.length, 0);
});

test('late initial theme read cannot overwrite a choice or migrate stale local theme', async () => {
  for (const saved of [true, false]) {
    const storage = memoryStorage({ 'dsh-find.theme': 'light' });
    const ui = mount({ settings: true, storage });
    const initial = ui.take('/settings');
    clickTheme(ui, 'dark');
    await respond(ui.take('/settings'), { ok: true, theme: 'dark' });
    await respond(initial, { ok: true, saved, theme: 'auto' });
    assert.equal(themeChoice(ui), 'dark');
    assert.equal(storage.getItem('dsh-find.theme'), 'dark');
    assert.equal(ui.requests.length, 0);
  }
});

test('initial Host theme supplies rollback before or after a failed save without replacing a pending choice', async () => {
  for (const initialFirst of [true, false]) {
    for (const mirrored of [false, true]) {
      const storage = memoryStorage(mirrored ? { 'dsh-find.theme': 'auto' } : {});
      const ui = mount({ settings: true, storage });
      const initial = ui.take('/settings');
      clickTheme(ui, 'light');
      const write = ui.take('/settings');
      if (initialFirst) {
        await respond(initial, { ok: true, saved: true, theme: 'dark' });
        assert.equal(themeChoice(ui), 'light', 'pending choice remains visible');
        assert.equal(storage.getItem('dsh-find.theme'), 'light');
      }
      write.reject(new Error('offline'));
      await flush();
      if (!initialFirst) await respond(initial, { ok: true, saved: true, theme: 'dark' });
      assert.equal(themeChoice(ui), 'dark');
      assert.equal(storage.getItem('dsh-find.theme'), 'dark');
      assert.ok(nodes(ui.settingsPanel()).some(node => node.props['data-error'] === 'true'));
      assert.equal(ui.requests.length, 0);
    }
  }
});

test('late initial theme cannot replace a successful write used for a later failed save', async () => {
  const storage = memoryStorage();
  const ui = mount({ settings: true, storage });
  const initial = ui.take('/settings');
  clickTheme(ui, 'light');
  await respond(ui.take('/settings'), { ok: true, theme: 'light' });
  clickTheme(ui, 'dark');
  ui.take('/settings').reject(new Error('offline'));
  await flush();
  await respond(initial, { ok: true, saved: true, theme: 'auto' });
  assert.equal(themeChoice(ui), 'light');
  assert.equal(storage.getItem('dsh-find.theme'), 'light');
});

test('failed old theme write preserves new choice and final failure restores confirmed theme', async () => {
  const storage = memoryStorage();
  const ui = mount({ settings: true, storage });
  await respond(ui.take('/settings'), { ok: true, saved: true, theme: 'auto' });
  clickTheme(ui, 'dark');
  const first = ui.take('/settings');
  clickTheme(ui, 'light');
  first.reject(new Error('offline'));
  await flush();
  assert.equal(themeChoice(ui), 'light');
  await respond(ui.take('/settings'), { ok: true, theme: 'light' });
  clickTheme(ui, 'dark');
  ui.take('/settings').reject(new Error('offline'));
  await flush();
  assert.equal(themeChoice(ui), 'light');
  assert.equal(storage.getItem('dsh-find.theme'), 'light');
  clickTheme(ui, 'light'); // Retrying the visible choice must still save after a failure.
  await respond(ui.take('/settings'), { ok: true, theme: 'light' });
});

test('local theme migration shares the save queue and old Hosts keep local choices', async () => {
  const storage = memoryStorage({ 'dsh-find.theme': 'light' });
  const ui = mount({ settings: true, storage });
  await respond(ui.take('/settings'), { ok: true, saved: false, theme: 'auto' });
  const migration = ui.take('/settings');
  clickTheme(ui, 'dark');
  assert.equal(ui.requests.length, 0);
  await respond(migration, { ok: true, theme: 'light' });
  assert.equal(themeChoice(ui), 'dark');
  const newest = ui.take('/settings');
  assert.deepEqual(JSON.parse(newest.options.body), { theme: 'dark' });
  newest.resolve({ ok: false, status: 404 });
  await flush();
  assert.equal(themeChoice(ui), 'dark');
  assert.equal(storage.getItem('dsh-find.theme'), 'dark');
});

test('text cards distinguish workspace ids and unregistered paths with equal titles', async () => {
  const ui = mount();
  const hits = [
    { workspaceId: 'a', workspaceTitle: 'project', workspacePath: 'E:/a' },
    { workspaceId: 'b', workspaceTitle: 'project', workspacePath: 'E:/b' },
    { workspaceId: 'a', workspaceTitle: 'renamed project', workspacePath: 'E:/a' },
    { workspacePath: 'E:/orphan-a' }, { workspacePath: 'E:/orphan-b' },
    { workspacePath: 'e:\\orphan-a\\' },
    { workspacePath: '/case/A' }, { workspacePath: '/case/a' },
  ].map((workspace, i) => ({ ...workspace, sessionId: 's' + i, title: 'Session ' + i,
    snippet: 'keyword', seq: 1, channel: 'conversation', speaker: 'user', occurrences: 1 }));
  ui.find(ui.byClass('dsh-find-input')).props.onChange({ target: { value: 'keyword' } });
  ui.button('Find');
  await respond(ui.take('/search'), { hits, totalHits: hits.length });
  assert.equal(nodes(ui.render()).filter(ui.byClass('dsh-find-card')).length, 6);
});

test('multiple matched content blocks have distinct row identities and preserve whitespace and Unicode highlights', async () => {
  const ui = mount();
  ui.find(ui.byClass('dsh-find-input')).props.onChange({ target: { value: 'i\u0307 tail' } });
  ui.button('Find');
  const hits = [0, 2].map((contentIndex) => ({ sessionId: 'same', title: 'Same message', seq: 7,
    channel: 'conversation', speaker: 'assistant', snippet: '😀İ\n\tTAIL rest', occurrences: 1,
    location: { contentIndex } }));
  await respond(ui.take('/search'), { hits, totalHits: 2 });
  const rows = nodes(ui.render()).filter(ui.byClass('dsh-find-row'));
  assert.equal(new Set(rows.map((row) => row.props.key)).size, 2);
  assert.ok(rows.every((row) => row.type === 'button' && row.props.type === 'button'));
  const highlight = nodes(rows[0]).find((node) => node.type.name === 'Highlighted');
  const rendered = highlight.type(highlight.props);
  assert.equal(nodes(rendered).find((node) => node.type === 'mark').children[0], 'İ\n\tTAIL');
  assert.equal(rendered.children.flat().filter((value) => typeof value === 'string').join(''), '😀 rest');
});

test('Enter submits only from the search input and never during IME composition', async () => {
  const ui = mount();
  const input = ui.find(ui.byClass('dsh-find-input'));
  const inputNode = { focus() {}, select() {} };
  input.props.ref.current = inputNode;
  input.props.onChange({ target: { value: 'needle' } });
  const dialog = ui.find((node) => node.props.role === 'dialog');
  let prevented = 0;
  const enter = { ...event, key: 'Enter', target: inputNode, preventDefault() { prevented++; } };
  for (const extra of [{ isComposing: true }, { nativeEvent: { isComposing: true } }, { keyCode: 229 }, { target: {} }]) {
    dialog.props.onKeyDown({ ...enter, ...extra });
  }
  assert.equal(ui.requests.length, 0);
  assert.equal(prevented, 0);
  dialog.props.onKeyDown(enter);
  assert.equal(prevented, 1);
  await respond(ui.take('/search'), { hits: [], totalHits: 0 });
});

test('media and files share the first outline and explicit rescans update both tabs', async () => {
  for (const firstTab of ['Files', 'Images/Videos']) {
    const ui = mount();
    ui.tab(firstTab);
    const outline = ui.take('/media/tree');
    ui.tab(firstTab === 'Files' ? 'Images/Videos' : 'Files');
    assert.equal(ui.requests.length, 0);
    await respond(outline, tree('first'));
    ui.tab('Files');
    assert.equal(ui.find((node) => node.type.name === 'FilesPanel').props.files.tree.workspaces[0].sessions[0].sessionId, 'first');
    fileButton(ui, 'Rescan');
    const refresh = ui.take('/media/tree');
    await respond(refresh, tree('second'));
    ui.tab('Images/Videos');
    ui.workspace();
    assert.ok(ui.find((node) => ui.byClass('dsh-find-session-row')(node) && node.props.title === 'second'));
    assert.equal(ui.requests.length, 0);
  }
});

test('a superseded outline cannot overwrite a newer rescan or leave files stuck loading', async () => {
  const ui = mount();
  ui.tab('Files');
  const stale = ui.take('/media/tree');
  ui.tab('Images/Videos');
  ui.find((node) => node.type === 'button' && node.children.includes('Rescan')).props.onClick(event);
  const current = ui.take('/media/tree');
  assert.equal(stale.signal.aborted, true);
  await respond(current, tree('new'));
  await respond(stale, tree('old'));
  ui.tab('Files');
  const files = ui.find((node) => node.type.name === 'FilesPanel').props.files;
  assert.equal(files.loading, false);
  assert.equal(files.error, false);
  assert.equal(files.tree.workspaces[0].sessions[0].sessionId, 'new');
  assert.equal(ui.requests.length, 0);
});

test('a failed shared outline refresh exposes a retry in an already initialized files tab', async () => {
  const ui = mount();
  ui.tab('Files');
  await respond(ui.take('/media/tree'), tree('old'));
  ui.tab('Images/Videos');
  ui.button('Rescan');
  const refresh = ui.take('/media/tree');
  ui.tab('Files');
  assert.equal(ui.find((node) => node.type.name === 'FilesPanel').props.files.loading, true);
  refresh.reject(new Error('offline'));
  await flush();
  const files = ui.find((node) => node.type.name === 'FilesPanel').props.files;
  assert.equal(files.loading, false);
  assert.equal(files.error, true);
  fileButton(ui, 'Retry');
  await respond(ui.take('/media/tree'), tree('recovered'));
  const recovered = ui.find((node) => node.type.name === 'FilesPanel').props.files;
  assert.equal(recovered.error, false);
  assert.equal(recovered.tree.workspaces[0].sessions[0].sessionId, 'recovered');
});

test('opening a media location uses POST and native buttons keep media controls keyboard reachable', async () => {
  const ui = mount();
  await startMedia(ui, 's');
  await respond(await startBatch(ui), { items: [item('s', 'image.png')], truncated: false });
  for (const className of ['dsh-find-ws-head', 'dsh-find-session-row', 'dsh-find-tile']) {
    assert.equal(ui.find(ui.byClass(className)).type, 'button');
  }
  ui.find(ui.byClass('dsh-find-tile')).props.onContextMenu(event);
  ui.button('Open file location');
  const reveal = ui.take('/media/reveal', 'image.png');
  assert.equal(reveal.options.method, 'POST');
  await respond(reveal, { ok: true });
  assert.equal(ui.find(ui.byClass('dsh-find-menu')), undefined);
});

test('save picker streams media directly and aborts a failed writable without reading a Blob', async () => {
  for (const fails of [false, true]) {
    const calls = [];
    const writable = { abort: async () => calls.push('abort') };
    const ui = mount({ viewport: { showSaveFilePicker: async () => ({ createWritable: async () => writable }) } });
    await startMedia(ui, 's');
    await respond(await startBatch(ui), { items: [{ ...item('s', 'image.png'), url: '/dsh-find/media/file?path=stream.png' }], truncated: false });
    ui.find(ui.byClass('dsh-find-tile')).props.onContextMenu(event);
    ui.button('Save as…');
    await flush();
    ui.take('/media/file').resolve({ ok: true,
      body: { async pipeTo(target) { assert.equal(target, writable); calls.push('pipe'); if (fails) throw new Error('disk full'); } },
      blob() { assert.fail('streaming save must not buffer a Blob'); },
    });
    await flush();
    assert.deepEqual(calls, fails ? ['pipe', 'abort'] : ['pipe']);
    assert.equal(!!ui.find(ui.byClass('dsh-find-menu')), fails);
  }
});

test('disposing cancels outstanding search, media and file requests and file publication', async () => {
  const ui = mount();
  ui.find(ui.byClass('dsh-find-input')).props.onChange({ target: { value: 'needle' } });
  ui.button('Find');
  const search = ui.take('/search');
  await startMedia(ui, 's');
  ui.workspace();
  ui.row('s');
  const media = ui.take('/media/session', 's');
  ui.tab('Files');
  await flush();
  fileButton(ui, 'Expand all');
  const file = ui.take('/files/session', 's');
  ui.dispose();
  assert.ok([search, media, file].every((request) => request.signal.aborted));
  await respond(search, { hits: [{ sessionId: 'old', channel: 'conversation', snippet: 'old' }], totalHits: 1 });
  await respond(media, { items: [item('s', 'old.png')] });
  await respond(file, filePayload('old'));
  assert.equal(ui.fileMetrics().timers, 0);
});

test('global Escape dismisses the media menu and preview before closing the palette', async () => {
  const ui = mount();
  await startMedia(ui, 's');
  await respond(await startBatch(ui), { items: [item('s', 'image.png')], truncated: false });
  ui.click(ui.byClass('dsh-find-tile'));
  assert.ok(ui.find(ui.byClass('dsh-find-preview')));
  ui.find(ui.byClass('dsh-find-tile')).props.onContextMenu(event);
  assert.ok(ui.find(ui.byClass('dsh-find-menu')));
  ui.close();
  assert.ok(ui.render());
  assert.equal(ui.find(ui.byClass('dsh-find-menu')), undefined);
  assert.ok(ui.find(ui.byClass('dsh-find-preview')));
  ui.close();
  assert.ok(ui.render());
  assert.equal(ui.find(ui.byClass('dsh-find-preview')), undefined);
  ui.close();
  assert.equal(ui.render(), null);
});

// Exercise the actual FileList component and its ref lifecycle against a shared
// viewport, while keeping each component's hooks separate (as React does).
function fileViewport() {
  const frames = new Map(), listeners = new Set(), observers = [];
  let sequence = 0, focused = null;
  const root = {
    clientTop: 0, clientHeight: 200, scrollTop: 0,
    getBoundingClientRect: () => ({ top: 40 }),
    addEventListener(name, callback) { assert.equal(name, 'scroll'); listeners.add(callback); },
    removeEventListener(name, callback) { assert.equal(name, 'scroll'); listeners.delete(callback); },
  };
  const viewport = {
    requestAnimationFrame(callback) { frames.set(++sequence, callback); return sequence; },
    cancelAnimationFrame(id) { frames.delete(id); },
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; this.targets = new Set(); this.disconnected = false; observers.push(this); }
      observe(node) { this.targets.add(node); }
      unobserve(node) { this.targets.delete(node); }
      disconnect() { this.targets.clear(); this.disconnected = true; }
    },
  };
  const flushFrame = () => {
    for (const [id, callback] of [...frames]) { frames.delete(id); callback(); }
  };
  return {
    root, viewport, frames, listeners, observers, flushFrame,
    scrollTo(offset) { root.scrollTop = offset; for (const listener of listeners) listener(); flushFrame(); },
    resize(height) { root.clientHeight = height; for (const observer of observers) if (!observer.disconnected) observer.callback(); flushFrame(); },
    mountList(ui, index, top = 0) {
      let ref, rendered, buttons = new Map();
      const node = {
        closest: () => root,
        getBoundingClientRect: () => ({ top: 40 + top - root.scrollTop }),
        contains: (target) => target === node || target?.list === node,
        compareDocumentPosition: (target) => target?.after ? 4 : 2,
        querySelector(selector) { return buttons.get(Number(selector.match(/data-file-index="(\d+)"/)[1])) || null; },
        focus() {
          const previous = focused; focused = node;
          rendered.props.onFocus({ target: node, currentTarget: node, relatedTarget: previous });
        },
      };
      function read() {
        const raw = nodes(ui.filePanel()).filter(child => child.type.name === 'FileList')[index];
        assert.ok(raw, 'expected mounted file list');
        rendered = ui.renderFileList(raw.type, raw.props, index);
        if (rendered.props.ref !== ref) { ref?.(null); ref = rendered.props.ref; ref?.(node); }
        buttons = new Map();
        for (const row of rendered.children.flat()) {
          const props = nodes(row).find(ui.byClass('dsh-find-file-name')).props;
          const button = {
            list: node, props, row,
            closest: () => ({ getAttribute: () => String(row.props['data-file-index']) }),
            focus() { focused = button; props.onFocus?.(); },
          };
          buttons.set(row.props['data-file-index'], button);
          props.ref?.(button);
        }
        return rendered;
      }
      return {
        read, node,
        titles: () => nodes(read()).filter(ui.byClass('dsh-find-file-name')).map(button => button.children[0]),
        enter(after = false) {
          rendered.props.onFocus({ target: node, currentTarget: node, relatedTarget: { after } });
          read();
        },
        focus(index) { assert.ok(buttons.has(index)); buttons.get(index).focus(); read(); },
        focused: () => focused?.row?.props['data-file-index'],
        key(key, shiftKey = false) {
          let prevented = false;
          rendered.props.onKeyDown({ target: focused, key, shiftKey, preventDefault() { prevented = true; } });
          read();
          return prevented;
        },
        blur() { rendered.props.onBlur({ currentTarget: node, relatedTarget: null }); focused = null; read(); },
        unmount() { ref?.(null); ref = undefined; ui.unmountFileList(index); },
      };
    },
  };
}
const manyFiles = (count, prefix = 'f') => Array.from({ length: count }, (_, i) => ({
  id: prefix + i, name: prefix + i + '.txt', speaker: 'user', kind: 'file', canReveal: true,
}));
const fileLists = ui => nodes(ui.filePanel()).filter(node => node.type.name === 'FileList');

async function loadFileRows(ui, session, items) {
  fileRow(ui, session);
  await respond(ui.take('/files/session', session), { items });
  ui.publishFiles();
}

test('10,000 files mount only visible and buffered rows across shared scroll and resize windows', async () => {
  const view = fileViewport(), ui = mount({ viewport: view.viewport });
  await startFiles(ui, 'first', 'second');
  fileWorkspace(ui);
  await loadFileRows(ui, 'first', manyFiles(10000));
  await loadFileRows(ui, 'second', manyFiles(10000, 'g'));
  const first = view.mountList(ui, 0), second = view.mountList(ui, 1, 300100);
  assert.equal(first.titles().length, 0);
  assert.equal(second.titles().length, 0);
  assert.equal(view.listeners.size, 1);
  assert.equal(view.observers.length, 1);
  view.flushFrame();
  const initial = first.titles();
  assert.ok(initial.includes('f0.txt'));
  assert.ok(initial.length < 30, 'must create fewer than 30 file buttons, not all 10,000');
  assert.deepEqual(second.titles(), []);
  const height = first.read().props.style.height;
  assert.equal(height, 300010);
  view.scrollTo(150000);
  const middle = first.titles();
  assert.ok(middle.includes('f5000.txt'));
  assert.equal(middle.includes('f0.txt'), false);
  assert.ok(middle.length < 30);
  assert.equal(first.read().props.style.height, height);
  view.resize(400);
  assert.ok(first.titles().length > middle.length);
  assert.ok(first.titles().length < 50);
  view.scrollTo(300500);
  assert.deepEqual(first.titles(), []);
  assert.ok(second.titles().includes('g0.txt'));
  first.unmount(); second.unmount();
  assert.equal(view.listeners.size, 0);
  assert.equal(view.frames.size, 0);
  assert.ok(view.observers.every(observer => observer.disconnected));
});

test('file windows update after filtering and collapsing, retain hierarchy, and clean up on unmount', async () => {
  const view = fileViewport(), ui = mount({ viewport: view.viewport });
  const items = manyFiles(10000);
  for (let i = 0; i < items.length; i++) items[i].speaker = i === 5000 ? 'assistant' : 'user';
  await startFiles(ui, 's'); fileWorkspace(ui);
  await loadFileRows(ui, 's', items);
  let list = view.mountList(ui, 0);
  list.read(); view.flushFrame(); view.scrollTo(150000);
  assert.ok(list.titles().includes('f5000.txt'));
  filePanelClick(ui, node => node.props['data-speaker'] === 'user');
  // The browser clamps scrollTop when the document shrinks.
  view.root.scrollTop = 0;
  list.read(); view.flushFrame();
  assert.deepEqual(list.titles(), ['f5000.txt']);
  assert.equal(list.read().props.style.height, 40);
  assert.ok(nodes(ui.filePanel()).some(node => node.props['aria-expanded'] === true && ui.byClass('dsh-find-session-row')(node)));
  fileRow(ui, 's');
  assert.equal(fileLists(ui).length, 0);
  list.unmount();
  assert.equal(view.listeners.size, 0);
  assert.equal(view.frames.size, 0);
  fileRow(ui, 's');
  list = view.mountList(ui, 0); list.read(); view.flushFrame();
  assert.deepEqual(list.titles(), ['f5000.txt']);
  assert.equal(ui.requests.length, 0);
  fileWorkspace(ui); list.unmount();
  assert.equal(fileLists(ui).length, 0);
  assert.ok(view.observers.every(observer => observer.disconnected));
});

test('file keyboard entry and navigation reach unmounted rows and preserve focused rows during scroll', async () => {
  const view = fileViewport(), ui = mount({ viewport: view.viewport });
  await startFiles(ui, 's'); fileWorkspace(ui);
  await loadFileRows(ui, 's', manyFiles(10000));
  const list = view.mountList(ui, 0);
  list.read(); view.flushFrame(); view.scrollTo(150000);
  list.read(); list.enter();
  assert.equal(list.focused(), 0);
  assert.ok(list.titles().includes('f0.txt'));
  assert.equal(list.key('End'), true);
  assert.equal(list.focused(), 9999);
  assert.equal(list.key('Tab'), false, 'Tab must leave at the last file');
  list.blur();
  view.scrollTo(150000); list.read(); list.enter(true);
  assert.equal(list.focused(), 9999, 'reverse Tab enters at the last file');
  assert.equal(list.key('Home'), true);
  assert.equal(list.focused(), 0);
  view.flushFrame(); list.read();
  for (let i = 1; i <= 25; i++) { assert.equal(list.key('Tab'), true); assert.equal(list.focused(), i); }
  assert.equal(list.key('ArrowDown'), true); assert.equal(list.focused(), 26);
  assert.equal(list.key('ArrowUp'), true); assert.equal(list.focused(), 25);
  assert.equal(list.key('Tab', true), true); assert.equal(list.focused(), 24);
  view.scrollTo(150000);
  assert.ok(list.titles().includes('f24.txt'), 'scrolling must not remove the focused file');
  assert.ok(list.titles().length < 30, 'a focus pin adds at most one row');
  list.blur(); assert.equal(list.titles().includes('f24.txt'), false);
  list.enter(); assert.equal(list.key('Tab', true), false, 'reverse Tab leaves at the first file');
  list.unmount();
});

test('virtual files retain reveal actions, busy/errors, unavailable status and correct row spacing', async () => {
  const view = fileViewport(), ui = mount({ viewport: view.viewport });
  const items = manyFiles(10000); items[1].canReveal = false;
  await startFiles(ui, 's'); fileWorkspace(ui);
  await loadFileRows(ui, 's', items);
  const list = view.mountList(ui, 0); list.read(); view.flushFrame();
  const rows = () => list.read().children.flat();
  const filename = row => nodes(row).find(ui.byClass('dsh-find-file-name'));
  assert.equal(rows()[1].props['aria-posinset'], 2);
  assert.equal(rows()[1].props['aria-setsize'], 10000);
  assert.equal(filename(rows()[1]).props['aria-disabled'], true);
  assert.equal(filename(rows()[1]).props.onClick, undefined);
  assert.ok(nodes(rows()[1]).some(node => node.children.includes('This file cannot be located on this machine.')));
  assert.equal(rows()[2].props.style.top - rows()[1].props.style.top, 52);
  filename(rows()[0]).props.onClick();
  let busy = rows()[0];
  assert.equal(filename(busy).props['aria-busy'], true);
  assert.equal(filename(busy).props.onClick, undefined);
  assert.equal(rows()[1].props.style.top - busy.props.style.top, 52);
  await respond(ui.take('/files/reveal', 'f0'), { ok: false, error: 'not-found' });
  assert.ok(nodes(rows()[0]).some(node => node.props.role === 'alert' && node.children.includes('File not found. It may have been removed.')));
  view.flushFrame(); view.scrollTo(150000); list.read();
  view.scrollTo(0);
  assert.ok(nodes(rows()[0]).some(node => node.children.includes('File not found. It may have been removed.')));
  filename(rows()[0]).props.onClick();
  await respond(ui.take('/files/reveal', 'f0'), { ok: true });
  assert.equal(rows()[1].props.style.top - rows()[0].props.style.top, 30);
  list.unmount();
});

test('file filters are reused per items array for counts, rendering, updates and previous filter combinations', async () => {
  const ui = mount(); let reads = 0;
  const tracked = manyFiles(10000).map((file, i) => ({ ...file, kind: i % 2 ? 'image' : 'file',
    get speaker() { reads++; return i % 2 ? 'assistant' : 'user'; },
  }));
  await startFiles(ui, 'first', 'second'); fileWorkspace(ui);
  const initialMediaToggle = nodes(ui.filePanel()).find(node => node.type === 'label' && nodes(node).some(child => child.children?.includes('Hide Images/Videos')));
  nodes(initialMediaToggle).find(node => node.type === 'input').props.onChange({ target: { checked: false } });
  await loadFileRows(ui, 'first', tracked);
  reads = 0; // Exclude the Host payload validation; count display filtering only.
  assert.equal(fileLists(ui)[0].props.items.length, 10000);
  assert.equal(reads, 10000, 'count and render share one filter pass');
  const original = fileLists(ui)[0].props.items;
  ui.filePanel(); ui.filePanel();
  assert.equal(reads, 10000);
  await loadFileRows(ui, 'second', manyFiles(1, 'other'));
  ui.filePanel();
  assert.equal(reads, 10000, 'loading another session must reuse the first session filter');
  filePanelClick(ui, node => node.props['data-speaker'] === 'user');
  assert.equal(fileLists(ui)[0].props.items.length, 5000);
  assert.equal(reads, 20000);
  filePanelClick(ui, node => node.props['data-speaker'] === 'user');
  assert.equal(fileLists(ui)[0].props.items, original);
  assert.equal(reads, 20000, 'returning to a previous filter reuses its result');
  const label = nodes(ui.filePanel()).find(node => node.type === 'label' && nodes(node).some(child => child.children?.includes('Hide Images/Videos')));
  nodes(label).find(node => node.type === 'input').props.onChange({ target: { checked: true } });
  assert.equal(fileLists(ui)[0].props.items.length, 5000);
  assert.equal(reads, 30000);
  assert.equal(fileLists(ui)[0].props.items.every(file => file.kind === 'file'), true);
  fileRow(ui, 'first'); fileRow(ui, 'first');
  assert.equal(reads, 30000);
  // A replaced items array must never return the old cached result.
  const entry = fileState(ui, 'first');
  entry.items = manyFiles(1, 'replacement');
  assert.deepEqual(Array.from(fileLists(ui)[0].props.items, file => file.id), ['replacement0']);
});

test('file list preserves native buttons and statuses without viewport observation support', async () => {
  const ui = mount();
  const items = manyFiles(3); items[1].canReveal = false;
  await startFiles(ui, 's'); fileWorkspace(ui);
  await loadFileRows(ui, 's', items);
  const raw = fileLists(ui)[0];
  const list = ui.renderFileList(raw.type, raw.props);
  const buttons = nodes(list).filter(ui.byClass('dsh-find-file-name'));
  assert.equal(buttons.length, 3);
  assert.equal(list.props['data-windowed'], undefined);
  assert.equal(list.props.ref, undefined);
  assert.equal(list.props.tabIndex, undefined);
  assert.ok(buttons.every(button => button.props.tabIndex === undefined));
  assert.equal(buttons[1].props.onClick, undefined);
  assert.equal(buttons[1].props['aria-disabled'], true);
  buttons[0].props.onClick();
  await respond(ui.take('/files/reveal', 'f0'), { ok: true });
});
