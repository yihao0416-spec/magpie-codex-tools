import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const bootScript = await readFile(new URL('../page/boot.js', import.meta.url), 'utf8');

test('waits for the Magpie bridge before navigating to the service page', async () => {
  let resolveReady;
  const ready = new Promise((resolve) => {
    resolveReady = resolve;
  });
  const redirects = [];
  const status = { textContent: '' };
  const context = {
    document: { getElementById: () => status },
    window: { magpie: { ready, service: 'http://127.0.0.1:43177/' } },
    location: { replace: (url) => redirects.push(url) },
    URL,
  };

  vm.runInNewContext(bootScript, context);
  await Promise.resolve();
  assert.deepEqual(redirects, []);

  resolveReady();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(redirects, ['http://127.0.0.1:43177/app.html']);
});

test('reports a failed bridge handshake without racing to an unproxied URL', async () => {
  const redirects = [];
  const status = { textContent: '' };
  const context = {
    document: { getElementById: () => status },
    window: { magpie: { ready: Promise.reject(new Error('bridge unavailable')) } },
    location: { replace: (url) => redirects.push(url) },
    URL,
  };

  vm.runInNewContext(bootScript, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(redirects.length, 0);
  assert.match(status.textContent, /Magpie 页面桥接暂不可用/);
});

test('navigates immediately after bridge ready without calling fetch inside sandboxed controls.html', async () => {
  const redirects = [];
  let fetchCalled = false;
  const status = { textContent: '' };
  const context = {
    document: { getElementById: () => status },
    window: { magpie: { ready: Promise.resolve({ dark: true }), service: 'http://127.0.0.1:43177/' } },
    location: { replace: (url) => redirects.push(url) },
    URL,
    fetch: async () => {
      fetchCalled = true;
      throw new Error('CSP blocked');
    },
  };

  vm.runInNewContext(bootScript, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fetchCalled, false);
  assert.deepEqual(redirects, ['http://127.0.0.1:43177/app.html?theme=dark']);
});
