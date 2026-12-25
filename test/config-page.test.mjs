import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { normalizeResponsesBase, parseModelIDs, readSettings, settingsPathFor } from '../magpie/config.mjs';
import { createControls } from '../magpie/controls.mjs';
import { readRoutes, switchRoutes } from '../magpie/relay.mjs';
import { deleteSessions, listSessions, purgeTrash, restoreSessions } from '../magpie/sessions.mjs';
import { runCleanup, scanCleanup } from '../magpie/cleanup.mjs';
import { createPageServiceHandler } from '../magpie/page-service.mjs';

function createFixtureCodexDb(codexHome, rows) {
  const dbPath = path.join(codexHome, 'state_5.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE threads (
    id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
    cwd TEXT, title TEXT, name TEXT, model TEXT, tokens_used INTEGER,
    archived INTEGER, is_pinned INTEGER
  )`);
  const insert = db.prepare(
    'INSERT INTO threads (id, rollout_path, created_at, updated_at, cwd, title, name, model, tokens_used, archived, is_pinned) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const r of rows) {
    insert.run(r.id, r.rollout_path, r.created_at, r.updated_at, r.cwd, r.title, r.name, r.model, r.tokens_used, r.archived, r.is_pinned);
  }
  db.close();
}

test('normalizes Responses base URLs and rejects unsafe schemes', () => {
  assert.equal(normalizeResponsesBase('https://relay.example/v1/responses/'), 'https://relay.example/v1');
  assert.equal(normalizeResponsesBase('http://localhost:8080'), 'http://localhost:8080/v1');
  assert.throws(() => normalizeResponsesBase('http://relay.example/v1'), /HTTPS/);
});

test('parses model identifiers and auto mode', () => {
  assert.deepEqual(parseModelIDs('gpt-a, gpt-b, gpt-a'), ['gpt-a', 'gpt-b']);
  assert.deepEqual(parseModelIDs('auto'), []);
  assert.deepEqual(parseModelIDs(''), []);
  assert.throws(() => parseModelIDs(Array.from({ length: 101 }, (_, index) => 'model-' + index).join(',')), /100/);
});

test('existing settings survive concurrent switch changes, failed starts and a restart', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'magpie-codex-tools-'));
  const codexHome = await mkdtemp(path.join(tmpdir(), 'magpie-codex-home-'));
  t.after(() => Promise.all([
    rm(directory, { recursive: true, force: true }),
    rm(codexHome, { recursive: true, force: true }),
  ]));
  await writeFile(path.join(codexHome, 'config.toml'), 'model = "gpt-5"\nmodel_reasoning_effort = "high"\n');
  const file = settingsPathFor(directory);
  await writeFile(path.join(directory, 'providers.json'), JSON.stringify({ providers: [] }));
  const widget = { status: 'off', async apply(options) { this.status = options.usage ? 'waiting' : 'off'; } };
  const controls = createControls(directory, file, undefined, widget, { codexHome });
  const pageToken = 'test-marker';
  const handler = createPageServiceHandler({ controls, pageToken, codexHome });
  const send = body => handler(new Request('http://127.0.0.1/api/config', {
    method: 'PUT', headers: { 'x-magpie-codex-tools': pageToken }, body: JSON.stringify(body),
  }));
  const results = await Promise.all([
    send({ key: 'usage', value: true }),
    send({ key: 'context', value: false }),
    send({ key: 'metrics', value: false }),
    send({ key: 'hotkey', value: false }),
  ]);
  assert.deepEqual(results.map(r => r.status), [200, 200, 200, 200]);
  assert.equal(widget.status, 'waiting');
  widget.status = 'off';
  await controls.restore();
  assert.equal(widget.status, 'waiting');
  const st = await controls.state();
  assert.equal(st.context, false);
  assert.equal(st.metrics, false);
  assert.equal(st.hotkey, false);
  assert.equal((await send({ key: 'tray', value: true })).status, 400);
  assert.equal((await send({ key: 'effort', value: 'xhigh' })).status, 400);
  assert.equal((await send({ key: 'compression', value: true })).status, 409);
  assert.equal((await readSettings(file)).compression, false);
  assert.equal((await send({ key: 'usage', value: false })).status, 200);
  assert.equal(widget.status, 'off');
  assert.equal((await send({ key: 'context', value: 'false' })).status, 400);
  assert.equal((await send({ key: 'apiKey', value: true })).status, 400);
  assert.equal((await send({ key: 'provider', id: '../bad', value: true })).status, 400);
  assert.equal((await handler(new Request('http://127.0.0.1/api/config'))).status, 403);
});

test('sessions delete moves to trash, restore round-trips losslessly, and purge cleans up', async t => {
  const codexHome = await mkdtemp(path.join(tmpdir(), 'magpie-codex-sessions-'));
  const trashDir = await mkdtemp(path.join(tmpdir(), 'magpie-codex-trash-'));
  t.after(() => Promise.all([
    rm(codexHome, { recursive: true, force: true }),
    rm(trashDir, { recursive: true, force: true }),
  ]));
  const sessDir = path.join(codexHome, 'sessions', '2026');
  await mkdir(sessDir, { recursive: true });
  const fileA = path.join(sessDir, 'a.jsonl');
  await writeFile(fileA, '{"type":"session_meta"}\n', 'utf8');
  createFixtureCodexDb(codexHome, [{
    id: 't1', rollout_path: fileA, created_at: 1000, updated_at: 2000,
    cwd: 'E:\\work\\demo', title: 'Alpha', name: '', model: 'gpt-5',
    tokens_used: 1234, archived: 0, is_pinned: 0,
  }]);

  let listed = await listSessions({ codexHome, trashDir, checkRunning: false });
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].project, 'demo');

  const del = await deleteSessions({ codexHome, trashDir, ids: ['t1'], checkRunning: false });
  assert.equal(del.deleted.length, 1);
  assert.equal(del.sessions.length, 0);
  assert.equal(del.trash.length, 1);
  assert.equal(existsSync(fileA), false);

  const res = await restoreSessions({ codexHome, trashDir, trashIds: del.deleted, checkRunning: false });
  assert.equal(res.restored, 1);
  assert.equal(res.sessions.length, 1);
  assert.equal(res.trash.length, 0);
  assert.equal(existsSync(fileA), true);

  const del2 = await deleteSessions({ codexHome, trashDir, ids: ['t1'], checkRunning: false });
  const purged = await purgeTrash({ trashDir, all: true });
  assert.equal(purged.purged, del2.deleted.length);
  listed = await listSessions({ codexHome, trashDir, checkRunning: false });
  assert.equal(listed.trash.length, 0);
});

test('cleanup scans and removes selected categories while sparing referenced sessions', async t => {
  const codexHome = await mkdtemp(path.join(tmpdir(), 'magpie-codex-clean-'));
  t.after(() => rm(codexHome, { recursive: true, force: true }));
  await mkdir(path.join(codexHome, '.tmp'), { recursive: true });
  await mkdir(path.join(codexHome, 'cache'), { recursive: true });
  await mkdir(path.join(codexHome, 'sessions'), { recursive: true });
  const refFile = path.join(codexHome, 'sessions', 'ref.jsonl');
  const orphanFile = path.join(codexHome, 'sessions', 'orphan.jsonl');
  await writeFile(path.join(codexHome, '.tmp', 'junk.bin'), '123456');
  await writeFile(path.join(codexHome, 'cache', 'c.bin'), 'abcdefg');
  await writeFile(path.join(codexHome, 'config.toml.bak.1'), 'bak');
  await writeFile(refFile, 'keep');
  await writeFile(orphanFile, 'drop');
  createFixtureCodexDb(codexHome, [{
    id: 'ref', rollout_path: refFile, created_at: 1, updated_at: 2,
    cwd: 'E:\\work', title: 'Ref', name: '', model: 'm', tokens_used: 1, archived: 0, is_pinned: 0,
  }]);

  const scan = await scanCleanup({ codexHome, checkRunning: false });
  assert.equal(scan.categories.find(c => c.id === 'orphan_sessions').files, 1);
  assert.equal(scan.categories.find(c => c.id === 'config_backups').files, 1);

  const result = await runCleanup({ codexHome, categories: ['tmp', 'cache', 'config_backups', 'orphan_sessions'], checkRunning: false });
  assert.equal(result.removedFiles, 4);
  assert.equal(existsSync(refFile), true);
  assert.equal(existsSync(orphanFile), false);
});

test('per-provider switch enables and disables individual providers independently', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'magpie-codex-tools-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = settingsPathFor(directory);
  const applied = [];
  let active = new Set();
  const relay = {
    async apply(target) {
      applied.push(target);
      if (target === null) {
        active = new Set(['naapi', 'codex666ai']);
        return Array.from(active);
      }
      active = new Set(Array.isArray(target) ? target : []);
      return Array.from(active);
    },
    async status() {
      return {
        routes: ['codex666ai', 'naapi', 'deepseek'].map(id => ({
          id, name: id, attached: active.has(id), supported: true, reason: '',
          enabled: active.has(id), active: active.has(id), plain: false, last: null,
        })),
        last: null,
        summary: { enabledCount: active.size, requests: 0, compressed: 0, originalBytes: 0, sentBytes: 0, savedBytes: 0 },
        running: active.size > 0,
      };
    },
  };
  const widget = { status: 'off', async apply() {} };
  const controls = createControls(directory, file, relay, widget);
  const pageToken = 'test-marker';
  const handler = createPageServiceHandler({ controls, pageToken });
  const send = body => handler(new Request('http://127.0.0.1/api/config', {
    method: 'PUT', headers: { 'x-magpie-codex-tools': pageToken }, body: JSON.stringify(body),
  }));

  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ compression: true, usage: false }));
  await controls.restore();
  let saved = await readSettings(file);
  assert.deepEqual(saved.compressionProviders, ['naapi', 'codex666ai']);
  assert.equal(saved.compression, true);

  assert.equal((await send({ key: 'provider', id: 'deepseek', value: true })).status, 200);
  saved = await readSettings(file);
  assert.deepEqual(new Set(saved.compressionProviders), new Set(['naapi', 'codex666ai', 'deepseek']));

  assert.equal((await send({ key: 'provider', id: 'naapi', value: false })).status, 200);
  saved = await readSettings(file);
  assert.deepEqual(new Set(saved.compressionProviders), new Set(['codex666ai', 'deepseek']));
  assert.equal(saved.compression, true);
  assert.ok(applied.length >= 3);
});

test('readRoutes discovers arbitrary Responses providers respecting order and support reasons', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'magpie-codex-tools-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'providers.json'), JSON.stringify({
    order: ['my-relay', 'agent2api', 'deepseek'],
    providers: [
      { id: 'deepseek', name: 'DeepSeek', responses: 'https://api.deepseek.com/v1' },
      { id: 'agent2api', name: 'agent2api', responses: 'http://127.0.0.1:3065/v1', baseAPI: 'responses' },
      { id: 'my-relay', name: 'My Relay', responses: 'https://my.example/v1' },
      { id: 'proxied', name: 'Proxied', responses: 'https://p.example/v1', proxy: 'http://127.0.0.1:7890' },
      { id: 'hidden-one', name: 'Hidden', responses: 'https://h.example/v1', hidden: true },
      { id: 'chat-only', name: 'ChatOnly', chat: 'https://c.example/v1' },
      { id: 'attached-hidden', name: 'Attached', responses: 'http://127.0.0.1:43178/attached-hidden/v1', addresses: ['https://ah.example/v1'], hidden: true },
    ],
  }));

  const routes = await readRoutes(directory);
  assert.deepEqual(routes.map(r => r.id), ['my-relay', 'agent2api', 'deepseek', 'proxied', 'attached-hidden']);
  assert.equal(routes.find(r => r.id === 'my-relay').supported, true);
  assert.equal(routes.find(r => r.id === 'deepseek').supported, true);
  assert.equal(routes.find(r => r.id === 'agent2api').supported, false);
  assert.match(routes.find(r => r.id === 'agent2api').reason, /本地/);
  assert.equal(routes.find(r => r.id === 'proxied').supported, false);
  assert.match(routes.find(r => r.id === 'proxied').reason, /代理/);
  assert.equal(routes.find(r => r.id === 'attached-hidden').attached, true);
  assert.equal(routes.find(r => r.id === 'attached-hidden').supported, true);
});

test('a partial route change is rolled back including a failed command that wrote its change', async () => {
  const routes = ['naapi', 'cccccc', 'codex666ai'].map(id => ({ id, name: id, base: 'https://' + id + '.example/v1', attached: false, supported: true, reason: '' }));
  const read = async () => structuredClone(routes);
  const change = async (route, on) => {
    routes.find(item => item.id === route.id).attached = on;
    if (on && route.id === 'cccccc') throw new Error('interrupted');
  };
  await assert.rejects(switchRoutes(read, true, change), /interrupted/);
  assert.ok(routes.every(r => !r.attached));
});

test('switchRoutes with a Set touches only changed providers and ignores unrelated unsupported ones', async () => {
  const routes = [
    { id: 'codex666ai', name: 'codex666ai', base: 'https://a.example/v1', attached: false, supported: true, reason: '' },
    { id: 'naapi', name: 'naapi', base: 'https://b.example/v1', attached: true, supported: true, reason: '' },
    { id: 'agent2api', name: 'agent2api', base: 'http://127.0.0.1:3065/v1', attached: false, supported: false, reason: '本地地址无需压缩' },
  ];
  const ops = [];
  const read = async () => structuredClone(routes);
  const change = async (route, on) => {
    ops.push([route.id, on]);
    routes.find(item => item.id === route.id).attached = on;
  };
  await switchRoutes(read, new Set(['codex666ai', 'naapi']), change);
  assert.deepEqual(ops, [['codex666ai', true]]);

  ops.length = 0;
  await switchRoutes(read, new Set(['codex666ai']), change);
  assert.deepEqual(ops, [['naapi', false]]);
  assert.equal(routes.find(r => r.id === 'codex666ai').attached, true);
  assert.equal(routes.find(r => r.id === 'naapi').attached, false);
});

test('serves the redesigned six-tab application with a per-start marker', async () => {
  const handler = createPageServiceHandler({ pageToken: 'test-marker' });
  const response = await handler(new Request('http://127.0.0.1/app.html'));
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /<meta name="magpie-page-token" content="test-marker">/);
  assert.doesNotMatch(html, /__MAGPIE_PAGE_TOKEN__|apiKey|baseURL/);
  assert.match(html, /role="tablist"/);
  assert.equal(html.match(/role="tab"/g).length, 6);
  assert.match(html, /id="providers"/);
  assert.match(html, /id="launch-default"/);
  assert.match(html, /id="kanban-grid"/);
  assert.match(html, /id="sessions-list"/);
  assert.match(html, /id="cleanup-list"/);
  assert.match(html, /id="enhance-requestStatus"/);
  assert.match(html, /id="compression-rebind"/);
  assert.match(html, /id="compression-reset-stats"/);
  assert.match(html, /id="enhance-wallpaperEnabled"/);
  assert.match(html, /id="enhance-welcomeEnabled"/);
  assert.match(html, /id="enhance-splashEnabled"/);
  assert.match(html, /插件不会在后台自动关闭或二次启动 Codex/);
  assert.doesNotMatch(html, /enhance-autoInject/);
  assert.doesNotMatch(html, /id="tray"/);
  assert.doesNotMatch(html, /id="enhance-kanbanDrawer"/);
  assert.doesNotMatch(html, /id="effort-group"/);
  assert.doesNotMatch(html, /id="codex-plugins-list"/);
  assert.doesNotMatch(html, /enhance-sidebarColors|enhance-stepwiseChips|enhance-turnRewind|enhance-chips|rewind-drawer/);
});

test('compression rebind and reset-stats endpoints delegate cleanly to controls/relay', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-cfg-rebind-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = settingsPathFor(dir);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ compression: true, compressionProviders: ['codex666ai', 'cccccc'], usage: false }));
  const applyCalls = [];
  let resetCalls = 0;
  let compressedCount = 3;
  const relay = {
    async apply(target, opts) { applyCalls.push({ target, opts }); return ['codex666ai', 'cccccc']; },
    async resetStats() { resetCalls += 1; compressedCount = 0; },
    async status() {
      return {
        routes: [],
        last: null,
        summary: { enabledCount: 2, requests: compressedCount, compressed: compressedCount, originalBytes: compressedCount * 2000, sentBytes: compressedCount * 200, savedBytes: compressedCount * 1800 },
        running: true,
      };
    },
  };
  const controls = createControls(dir, file, relay, { status: 'off', async apply() {} });
  await controls.restore();
  assert.equal(applyCalls[0].opts?.tolerateUnsupported, true);
  assert.equal(Boolean(applyCalls[0].opts?.rebind), false);

  const token = 'cmp-tok';
  const handler = createPageServiceHandler({ controls, pageToken: token });

  assert.equal((await handler(new Request('http://127.0.0.1/api/compression/rebind', { method: 'POST' }))).status, 403);
  const reb = await handler(new Request('http://127.0.0.1/api/compression/rebind', {
    method: 'POST', headers: { 'x-magpie-codex-tools': token },
  }));
  assert.equal(reb.status, 200);
  assert.equal(applyCalls.length, 2);
  assert.deepEqual(applyCalls[1].target, ['codex666ai', 'cccccc']);
  assert.equal(applyCalls[1].opts?.rebind, true);
  assert.equal(applyCalls[1].opts?.tolerateUnsupported, true);

  const rst = await handler(new Request('http://127.0.0.1/api/compression/reset-stats', {
    method: 'POST', headers: { 'x-magpie-codex-tools': token },
  }));
  assert.equal(rst.status, 200);
  assert.equal(resetCalls, 1);
  assert.equal((await rst.json()).summary.compressed, 0);
});
