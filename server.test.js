'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Readable } = require('node:stream');

const source = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');

function setup() {
  const files = new Map();
  const root = '/test-shares';
  const ttl = 3600000;
  let handler;
  let full = false;
  let collision = false;
  let collisionTriggered = false;
  let nextFd = 1;
  const descriptors = new Map();
  const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
  const fakeFs = {
    mkdirSync() {},
    existsSync: (file) => files.has(file),
    readdirSync: () => full
      ? Array.from({ length: 1000000 }, (_, i) => `${String(i).padStart(6, '0')}.txt`)
      : [...files.keys()].map((file) => path.basename(file)),
    openSync(file) {
      if (collision && !collisionTriggered) {
        collisionTriggered = true;
        files.set(file, { content: 'existing', mtimeMs: Date.now() });
      }
      if (files.has(file)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      files.set(file, { content: '', mtimeMs: Date.now() });
      descriptors.set(nextFd, file);
      return nextFd++;
    },
    closeSync: (fd) => descriptors.delete(fd),
    writeFileSync(file, content, options) {
      if (typeof file === 'number') file = descriptors.get(file);
      if (options && options.flag === 'wx' && files.has(file)) {
        throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      }
      files.set(file, { content, mtimeMs: Date.now() });
    },
    readFileSync(file) {
      if (files.has(file)) return files.get(file).content;
      if (file.startsWith(path.join(__dirname, 'public'))) return fs.readFileSync(file, 'utf8');
      throw missing();
    },
    statSync(file) {
      if (!files.has(file)) throw missing();
      return { mtimeMs: files.get(file).mtimeMs };
    },
    unlinkSync(file) { if (!files.delete(file)) throw missing(); },
    renameSync(from, to) { files.set(to, files.get(from)); files.delete(from); },
  };
  const cleanup = () => {
    for (const [file, value] of files) {
      if (!path.basename(file).startsWith('.') && Date.now() - value.mtimeMs >= ttl) files.delete(file);
    }
    return { removed: [], kept: files.size, errors: [] };
  };
  vm.runInNewContext(source, {
    require(name) {
      if (name === 'fs') return fakeFs;
      if (name === 'http') return { createServer(fn) { handler = fn; return { listen() {} }; } };
      if (name === './cleanup') return { cleanExpired: cleanup, TTL_MS: ttl, TTL_MINUTES: 60, SHARES_DIR: root };
      if (name === 'crypto') return { ...require('node:crypto'), randomInt: () => 0 };
      return require(name);
    },
    __dirname, process: { env: {}, on() {} }, console: { log() {}, error() {} },
    Buffer, URL, setInterval: () => ({ unref() {} }),
  });
  async function request(url, payload) {
    const req = Readable.from(payload === undefined ? [] : [Buffer.from(JSON.stringify(payload))]);
    Object.assign(req, { method: payload === undefined ? 'GET' : 'POST', url, headers: { host: 'example.test' } });
    return new Promise((resolve, reject) => {
      const res = {
        writeHead(status, headers) { this.status = status; this.headers = headers; },
        end(body) { resolve({ status: this.status, body, json: () => JSON.parse(body) }); },
        on() {},
      };
      Promise.resolve(handler(req, res)).catch(reject);
    });
  }
  return { request, files, root, setFull: () => { full = true; }, setCollision: () => { collision = true; } };
}

test('ordinary sharing stays unchanged; quick sharing has six digits and same content/TTL/removal', async () => {
  const app = setup();
  const ordinary = (await app.request('/api/share', { content: 'normal' })).json();
  assert.match(ordinary.token, /^[A-Za-z0-9_-]{16}$/);
  const quick = (await app.request('/api/share', { content: '中文\n<script>原样保留', quickShare: true })).json();
  assert.equal(quick.token, '000000');
  assert.equal(quick.ttlMinutes, 60);
  assert.ok(Math.abs(quick.expiresAt - Date.now() - 3600000) < 1000);
  assert.match(quick.url, /\/s\/000000$/);
  assert.equal((await app.request(`/source/${quick.token}`)).body, '中文\n<script>原样保留');
  assert.equal((await app.request(`/s/${quick.token}`)).status, 200);
  const second = (await app.request('/api/share', { content: 'second', quickShare: true })).json();
  assert.equal(second.token, '000001');
  assert.equal((await app.request('/api/remove', { token: quick.token, sec: 'wrong' })).status, 403);
  assert.equal((await app.request('/api/remove', { token: quick.token, sec: quick.sec })).status, 200);
  assert.equal((await app.request(`/s/${quick.token}`)).status, 410);
  assert.equal(app.files.has(`${app.root}/${quick.token}.sec`), false);
});

test('quick numbers are reusable after expiration or manual removal', async () => {
  const app = setup();
  const share = (await app.request('/api/share', { content: 'expire', quickShare: true })).json();
  for (const ext of ['txt', 'sec']) app.files.get(`${app.root}/${share.token}.${ext}`).mtimeMs -= 3600001;
  assert.equal((await app.request(`/s/${share.token}`)).status, 410);
  assert.equal(app.files.has(`${app.root}/${share.token}.sec`), false);
  assert.equal((await app.request('/api/share', { content: 'reuse', quickShare: true })).json().token, share.token);
});

test('occupied credentials and concurrent exclusive-create collisions never overwrite data', async () => {
  const app = setup();
  app.files.set(`${app.root}/000000.sec`, { content: 'old-secret', mtimeMs: Date.now() });
  app.setCollision();
  const share = (await app.request('/api/share', { content: 'new', quickShare: true })).json();
  assert.equal(share.token, '000002');
  assert.equal(app.files.get(`${app.root}/000001.txt`).content, 'existing');
  assert.equal(app.files.get(`${app.root}/000000.sec`).content, 'old-secret');
});

test('full number pool returns exact resource message and does not affect ordinary sharing', async () => {
  const app = setup();
  app.setFull();
  const response = await app.request('/api/share', { content: 'full', quickShare: true });
  assert.equal(response.status, 409);
  assert.equal(response.json().error, '暂无快速分享资源，请等待');
  assert.equal((await app.request('/api/share', { content: 'normal' })).status, 200);
});

test('resolve API validates existing, missing, expired and removed resources', async () => {
  const app = setup();
  for (const quickShare of [true, false]) {
    const share = (await app.request('/api/share', { content: 'resolve', quickShare })).json();
    const response = await app.request(`/api/resolve/${share.token}`);
    assert.equal(response.status, 200);
    assert.equal(response.json().url, `http://example.test/s/${share.token}`);
    assert.equal(response.json().content, undefined);
    await app.request('/api/remove', { token: share.token, sec: share.sec });
    assert.equal((await app.request(`/api/resolve/${share.token}`)).status, 404);
  }
  const missing = await app.request('/api/resolve/999999');
  assert.equal(missing.status, 404);
  assert.equal(missing.json().error, '没有对应内容存在或者已经过期');
  assert.equal((await app.request('/api/resolve/%2Fetc')).status, 400);
  const share = (await app.request('/api/share', { content: 'expire', quickShare: true })).json();
  app.files.get(`${app.root}/${share.token}.txt`).mtimeMs -= 3600001;
  assert.equal((await app.request(`/api/resolve/${share.token}`)).status, 404);
});

test('frontend switch is right of share button, defaults off and sends selected mode', () => {
  const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
  assert.ok(html.indexOf('id="quickShare"') > html.indexOf('id="share"'));
  assert.match(html, /title="快速分享"/);
  assert.doesNotMatch(html.match(/<input id="quickShare"[^>]+>/)[0], /checked/);
  assert.match(html, /JSON\.stringify\(\{ content, quickShare: quickShareEl\.checked \}\)/);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  new vm.Script(script);
  assert.match(html, /class="quick-label"[^>]*>快速<\/span>/);
  assert.match(html, /\.icon-btn, \.quick-share-toggle \{ width: 44px; height: 44px; \}/);
});

test('resolve dialog opens, validates, navigates and reports unavailable content', async () => {
  const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
  const elements = new Map();
  const navigations = [];
  const requests = [];
  let available = true;
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      value: '', hidden: true, style: {}, handlers: {}, focus() {},
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(name, handler) { this.handlers[name] = handler; },
    });
    return elements.get(id);
  };
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document: { getElementById: element, querySelector: element, addEventListener() {} },
    window: { addEventListener() {} }, Blob,
    setTimeout: () => 1, clearTimeout() {},
    location: { assign: (url) => navigations.push(url) },
    async fetch(url) {
      if (url === '/api/stats') return { ok: false };
      requests.push(url);
      return { ok: available, json: async () => available
        ? { url: 'http://example.test/s/001234' }
        : { error: '没有对应内容存在或者已经过期' } };
    },
  });
  element('resolveOpen').handlers.click();
  assert.equal(element('resolveDialog').hidden, false);
  const submit = () => element('resolveForm').handlers.submit({ preventDefault() {} });
  element('resolveInput').value = '../invalid';
  await submit();
  assert.equal(requests.length, 0);
  element('resolveInput').value = ' 001234 ';
  await submit();
  assert.equal(requests[0], '/api/resolve/001234');
  assert.equal(navigations[0], 'http://example.test/s/001234');
  available = false;
  await submit();
  assert.equal(navigations.length, 1);
  assert.equal(element('toast').textContent, '没有对应内容存在或者已经过期');
  element('resolveCancel').handlers.click();
  assert.equal(element('resolveDialog').hidden, true);
});

test('frontend removal uses inline confirmation then submits creator credentials', async () => {
  const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
  const elements = new Map();
  const requests = [];
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      value: '', checked: true, hidden: true, style: {},
      classList: { add() {}, remove() {}, toggle() {} },
      handlers: {}, addEventListener(name, fn) { this.handlers[name] = fn; },
      scrollIntoView() {}, getBoundingClientRect() { return { bottom: 0 }; },
    });
    return elements.get(id);
  }
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document: { getElementById: element, querySelector: element, addEventListener() {} },
    window: { addEventListener() {}, innerHeight: 900 }, Blob,
    setTimeout: () => 1, clearTimeout() {},
    async fetch(url, options) {
      if (url === '/api/stats') return { ok: false };
      requests.push({ url, body: JSON.parse(options.body) });
      return { ok: true, json: async () => url === '/api/share'
        ? { token: '123456', sec: 'creator-secret', url: '/s/123456', expiresAt: Date.now() + 3600000 }
        : { ok: true } };
    },
  });
  element('content').value = 'test';
  await element('share').handlers.click();
  assert.equal(element('result').hidden, false);
  await element('revoke').handlers.click();
  assert.equal(requests.length, 1);
  assert.equal(element('revoke').textContent, '确认移除？');
  await element('revoke').handlers.click();
  assert.equal(requests[1].url, '/api/remove');
  assert.deepEqual(requests[1].body, { token: '123456', sec: 'creator-secret' });
  assert.equal(element('result').hidden, true);
  assert.equal(element('revoke').disabled, false);
});
