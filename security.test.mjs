import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { apply } from './index.js';

function mount(connection) {
  let route;
  const touched = [];
  apply({
    get(key) {
      if (key === 'connection') return connection;
      touched.push(key);
      return undefined;
    },
    webServer: { register(value) { route = value; } },
  });
  touched.length = 0;
  const request = (path, method = 'GET', headers = {}) => new Promise((resolve) => {
    const req = new EventEmitter();
    Object.assign(req, { url: '/dsh-find' + path, method, headers });
    const res = new EventEmitter();
    const responseHeaders = {};
    res.setHeader = (key, value) => { responseHeaders[key] = value; };
    res.writeHead = (status) => { res.statusCode = status; };
    res.end = (body) => resolve({ status: res.statusCode, headers: responseHeaders, body: JSON.parse(body) });
    route.handler(req, res);
  });
  return { request, touched };
}

const paths = ['/health', '/settings', '/search?q=hello', '/pending', '/media', '/media/tree', '/media/session?id=one',
  '/media/file?path=E%3A%2Fsecret.png', '/media/attachment?sha=' + 'a'.repeat(64), '/media/thumbnail?id=one',
  '/media/reveal?id=one', '/media/delete?id=one', '/files/tree', '/files/session?id=one', '/files/reveal?id=one'];

test('every plugin endpoint requires the Host connection admission before reading or mutating data', async () => {
  for (const status of [401, 403]) {
    const received = [];
    const { request, touched } = mount({ requestRejection(req) { received.push(req); return status; } });
    for (const path of paths) {
      const response = await request(path, path.includes('/delete') || path.includes('/reveal') || path === '/settings' ? 'POST' : 'GET',
        { origin: 'https://untrusted.invalid', 'sec-fetch-site': 'cross-site' });
      assert.equal(response.status, status, path);
      assert.deepEqual(response.body, { error: status === 401 ? 'unauthorized' : 'forbidden' });
    }
    assert.equal(received.length, paths.length);
    assert.ok(received.every((req) => req.headers.origin === 'https://untrusted.invalid'));
    assert.deepEqual(touched, []);
  }
});

test('a missing or broken Host authentication service fails closed', async () => {
  for (const connection of [undefined, {}, { requestRejection() { throw new Error('offline'); } }]) {
    const { request, touched } = mount(connection);
    for (const path of ['/health', '/media/file?path=E%3A%2Fsecret.png', '/settings']) {
      const response = await request(path, path === '/settings' ? 'POST' : 'GET');
      assert.equal(response.status, 503);
      assert.deepEqual(response.body, { error: 'authentication-unavailable' });
    }
    assert.deepEqual(touched, []);
  }
});

test('media actions reject GET, reads reject POST, and settings rejects form content', async () => {
  const { request, touched } = mount({ requestRejection: () => undefined });
  for (const path of ['/media/reveal?id=one', '/media/delete?id=one', '/files/reveal?id=one']) {
    const response = await request(path);
    assert.equal(response.status, 405);
    assert.equal(response.headers.allow, 'POST');
  }
  for (const path of ['/health', '/search?q=hello', '/media/tree', '/files/tree', '/media/file?path=E%3A%2Fsecret.png']) {
    const response = await request(path, 'POST');
    assert.equal(response.status, 405);
  }
  const form = await request('/settings', 'POST', { 'content-type': 'text/plain' });
  assert.equal(form.status, 415);
  assert.deepEqual(form.body, { error: 'unsupported-content-type' });
  assert.deepEqual(touched, []);
});
