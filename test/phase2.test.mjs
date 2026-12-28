import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  extractModelFromBody,
  extractSessionIdFromBody,
  mergeLiveActivity,
  parseSseChunk,
  parseTailActivity,
  readActiveCodexActivity,
  readThreadActivity,
  resolveThreadContext,
} from '../magpie/activity.mjs';
import { clearAsset, getAssetFlags, readAssetDataUrl, saveAsset } from '../magpie/assets.mjs';
import { createSessionStatsReader, parseSessionJsonl } from '../magpie/session-stats.mjs';
import { addTask, deleteTask, listProjects, updateTask, upsertProject } from '../magpie/projects.mjs';
import { createLauncher } from '../magpie/launcher.mjs';
import { aggregateCodexToday, createOverviewReader, normalizeQuotas, parseUsageCsv } from '../magpie/overview.mjs';
import {
  assertSupportedCodexLaunchTarget,
  buildAppxDiscoveryScript,
  buildExplorerLaunchScript,
  buildLaunchHelperScript,
  buildWmiLaunchScript,
  findCodexDesktop,
  getRuntimeSource,
  isMainCodexExecutable,
  isProtectedWindowsAppsPath,
  isSafeExecutionAlias,
  parseAppxDiscoveryOutput,
  quoteWinArg,
  selectCodexExecutionAlias,
  windowsLocalAppData,
  windowsPowerShellPath,
} from '../magpie/cdp-client.mjs';
import { createControls } from '../magpie/controls.mjs';
import { readSettings, settingsPathFor } from '../magpie/config.mjs';
import { createPageServiceHandler } from '../magpie/page-service.mjs';

function makeDb(codexHome, rows) {
  const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  db.exec(`CREATE TABLE threads (
    id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
    cwd TEXT, title TEXT, name TEXT, model TEXT, tokens_used INTEGER, archived INTEGER, is_pinned INTEGER
  )`);
  const ins = db.prepare(
    'INSERT INTO threads (id, rollout_path, created_at, updated_at, cwd, title, name, model, tokens_used, archived, is_pinned) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const r of rows) ins.run(r.id, r.rollout_path, r.created_at, r.updated_at, r.cwd, r.title, r.name, r.model, r.tokens_used, r.archived, r.is_pinned);
  db.close();
}

test('projects discovers Codex projects and persists Kanban CRUD', async t => {
  const codexHome = await mkdtemp(path.join(tmpdir(), 'magpie-p2-proj-'));
  const dataDir = await mkdtemp(path.join(tmpdir(), 'magpie-p2-store-'));
  t.after(() => Promise.all([
    rm(codexHome, { recursive: true, force: true }),
    rm(dataDir, { recursive: true, force: true }),
  ]));
  const storePath = path.join(dataDir, 'codex-projects.json');
  makeDb(codexHome, [
    { id: 's1', rollout_path: '', created_at: 1, updated_at: 5000, cwd: 'E:\\workspace\\alpha', title: 'Alpha Task', name: '', model: 'gpt-5', tokens_used: 100, archived: 0, is_pinned: 0 },
  ]);

  let res = await listProjects({ codexHome, storePath });
  assert.equal(res.projects.length, 1);
  assert.equal(res.projects[0].name, 'alpha');

  const task = await addTask({ storePath, cwd: 'E:\\workspace\\alpha', title: '修 Bug', priority: 'high' });
  await updateTask({ storePath, cwd: 'E:\\workspace\\alpha', taskId: task.id, status: 'doing' });
  await upsertProject({ storePath, cwd: 'E:\\workspace\\alpha', notes: 'npm test' });

  res = await listProjects({ codexHome, storePath });
  assert.equal(res.projects[0].notes, 'npm test');
  assert.equal(res.projects[0].tasks[0].status, 'doing');
  assert.equal(res.projects[0].tasks[0].priority, 'high');

  await deleteTask({ storePath, cwd: 'E:\\workspace\\alpha', taskId: task.id });
  res = await listProjects({ codexHome, storePath });
  assert.equal(res.projects[0].tasks.length, 0);
});

test('launcher creates and deletes isolated B5 instances with config.toml', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'magpie-p2-launch-'));
  const codexHome = await mkdtemp(path.join(tmpdir(), 'magpie-p2-lhome-'));
  t.after(() => Promise.all([
    rm(dataDir, { recursive: true, force: true }),
    rm(codexHome, { recursive: true, force: true }),
  ]));
  const launcher = createLauncher({
    dataDir,
    codexHome,
    trashDir: path.join(dataDir, 'trash'),
    projectsStorePath: path.join(dataDir, 'p.json'),
    deps: {
      findCodexDesktop: async () => ({ executable: null, appxPackage: null }),
      listCdpTargets: async () => [],
      findNormalCodexMainProcess: async () => null,
    },
  });
  const created = await launcher.createInstance({ name: '测试实例', model: 'gpt-5' });
  const custom = created.instances.find(i => !i.builtin);
  assert.ok(custom);
  assert.equal(custom.port, 9331);
  const instConfig = path.join(dataDir, 'codex-instances', custom.id, 'codex-home', 'config.toml');
  assert.equal(existsSync(instConfig), true);
  assert.match(await readFile(instConfig, 'utf8'), /wire_api = "responses"/);

  const afterDel = await launcher.deleteInstance(custom.id);
  assert.equal(afterDel.instances.filter(i => !i.builtin).length, 0);
});

test('activity helpers extract model, detect active JSONL turns, and prioritize relay in-flight', async t => {
  assert.equal(extractModelFromBody(Buffer.from(JSON.stringify({ model: 'cccccc/gpt-6.2-sol', input: 'hi' }))), 'gpt-6.2-sol');
  const tailLarge = Buffer.from('{"input":"' + 'x'.repeat(5000) + '","model":"codex666ai/gpt-6-luna"}');
  assert.equal(extractModelFromBody(tailLarge), 'gpt-6-luna');

  // Model past 20KB after a JSON schema property named "model":{"type":"string"}.
  const middleLarge = Buffer.from(JSON.stringify({
    tools: [{ type: 'function', parameters: { properties: { model: { type: 'string' } } } }],
    instructions: 'a'.repeat(22000),
    model: 'cccccc/gpt-6.2-sol',
    input: 'b'.repeat(6000),
  }));
  assert.equal(extractModelFromBody(middleLarge), 'gpt-6.2-sol');

  // SSE chunk parsing across split lines: model from response.created, delta estimate, exact usage on completed.
  const acc = { model: '', deltaChars: 0, estOutputTokens: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0 };
  let carry = parseSseChunk('', 'data: {"type":"response.created","response":{"model":"cccccc/gpt-6.2-sol"}}\n\ndata: {"type":"response.output_text.delta","del', acc);
  assert.equal(acc.model, 'gpt-6.2-sol');
  carry = parseSseChunk(carry, 'ta":"hello world testing tokens"}\n\n', acc);
  assert.ok(acc.estOutputTokens > 0);
  parseSseChunk(carry, 'data: {"type":"response.completed","response":{"usage":{"input_tokens":1200,"output_tokens":345,"total_tokens":1545}}}\n\n', acc);
  assert.equal(acc.totalTokens, 1545);
  assert.equal(acc.outputTokens, 345);

  const now = Date.parse('2026-12-23T10:05:00.000Z');
  const activeText = [
    JSON.stringify({ timestamp: '2026-12-23T10:04:50.000Z', type: 'event_msg', payload: { type: 'task_started' } }),
    JSON.stringify({ timestamp: '2026-12-23T10:04:51.000Z', type: 'turn_context', payload: { model: 'cccccc/gpt-6-luna' } }),
    JSON.stringify({ timestamp: '2026-12-23T10:04:52.000Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1000, output_tokens: 50, total_tokens: 1050 } } } }),
  ].join('\n');
  const parsed = parseTailActivity(activeText, '', now);
  assert.equal(parsed.model, 'gpt-6-luna');
  assert.equal(parsed.phase, 'requesting');
  assert.equal(parsed.tokens, 1050);

  const thinkingText = activeText + '\n' + JSON.stringify({ timestamp: '2026-12-23T10:04:55.000Z', type: 'response_item', payload: { type: 'reasoning' } });
  assert.equal(parseTailActivity(thinkingText, '', now).phase, 'thinking');

  const toolText = thinkingText + '\n' + JSON.stringify({ timestamp: '2026-12-23T10:04:56.000Z', type: 'response_item', payload: { type: 'custom_tool_call' } });
  assert.equal(parseTailActivity(toolText, '', now).phase, 'tool');

  const doneText = toolText + '\n' + JSON.stringify({ timestamp: '2026-12-23T10:04:59.000Z', type: 'event_msg', payload: { type: 'task_complete' } });
  assert.equal(parseTailActivity(doneText, '', now), null);

  const codexHome = await mkdtemp(path.join(tmpdir(), 'magpie-p2-act-'));
  t.after(() => rm(codexHome, { recursive: true, force: true }));
  const sessDir = path.join(codexHome, 'sessions');
  await mkdir(sessDir, { recursive: true });
  const f1 = path.join(sessDir, 'a1.jsonl');
  const f2 = path.join(sessDir, 'a2.jsonl');
  const f3 = path.join(sessDir, 'a3.jsonl');
  await writeFile(f1, activeText + '\n', 'utf8');
  await writeFile(f2, toolText + '\n', 'utf8');
  await writeFile(f3, doneText + '\n', 'utf8');
  const mtimeSec = now / 1000;
  await Promise.all([utimes(f1, mtimeSec, mtimeSec), utimes(f2, mtimeSec, mtimeSec), utimes(f3, mtimeSec, mtimeSec)]);
  makeDb(codexHome, [
    { id: 'a1', rollout_path: f1, created_at: 1, updated_at: 300, cwd: 'E:\\w', title: 'A1', name: '', model: 'cccccc/gpt-6-luna', tokens_used: 1, archived: 0, is_pinned: 0 },
    { id: 'a2', rollout_path: f2, created_at: 1, updated_at: 299, cwd: 'E:\\w', title: 'A2', name: '', model: 'codex666ai/gpt-6.3-astra', tokens_used: 1, archived: 0, is_pinned: 0 },
    { id: 'a3', rollout_path: f3, created_at: 1, updated_at: 298, cwd: 'E:\\w', title: 'A3', name: '', model: 'm', tokens_used: 1, archived: 0, is_pinned: 0 },
  ]);

  const jsonlActive = await readActiveCodexActivity({ codexHome, now, maxAgeMs: 180_000 });
  assert.equal(jsonlActive.length, 2);

  const mergedJsonl = mergeLiveActivity({ relayInFlight: [], jsonlActive, now });
  assert.equal(mergedJsonl.extra, 1);
  assert.equal(mergedJsonl.tokens, 1050);
  assert.ok(['正在请求', '执行工具'].includes(mergedJsonl.label));

  // Relay falls back to JSONL model when relay model is empty, and exposes est/exact tokens.
  const mergedRelay = mergeLiveActivity({
    relayInFlight: [{ model: '', phase: 'streaming', startedAt: now - 4000, estOutputTokens: 120 }],
    jsonlActive,
    now,
  });
  assert.equal(mergedRelay.phase, 'streaming');
  assert.equal(mergedRelay.label, '正在生成');
  assert.equal(mergedRelay.model, 'gpt-6-luna');
  assert.equal(mergedRelay.tokens, 120);
  assert.equal(mergedRelay.approxTokens, true);
  assert.equal(mergedRelay.extra, 1);

  const mergedDone = mergeLiveActivity({
    relayInFlight: [],
    jsonlActive: [],
    lastCompleted: { model: 'gpt-6.2-sol', startedAt: now - 8000, endedAt: now - 1000, durationSec: 7, tokens: 2048, outputTokens: 256, approxTokens: false },
    domRunning: false,
    now,
  });
  assert.equal(mergedDone.phase, 'done');
  assert.equal(mergedDone.label, '已完成');
  assert.equal(mergedDone.tokens, 2048);
  assert.equal(mergedDone.durationSec, 7);
});

test('per-session isolation prevents background threads and relay requests from leaking into idle views', async t => {
  const bigBody = Buffer.from(JSON.stringify({
    instructions: 'x'.repeat(18000),
    prompt_cache_key: '01a28727-9932-7f03-9979-845b38fe5024',
    model: 'codex666ai/gpt-6.3-astra',
    input: 'hi',
  }));
  assert.equal(extractSessionIdFromBody(bigBody), '01a28727-9932-7f03-9979-845b38fe5024');

  const now = Date.parse('2026-12-24T05:20:00.000Z');
  const activeA = [
    JSON.stringify({ timestamp: '2026-12-24T05:19:40.000Z', type: 'event_msg', payload: { type: 'task_started' } }),
    JSON.stringify({ timestamp: '2026-12-24T05:19:41.000Z', type: 'turn_context', payload: { model: 'cccccc/gpt-6.2-sol' } }),
  ].join('\n') + '\n';
  const activeB = [
    JSON.stringify({ timestamp: '2026-12-24T05:19:45.000Z', type: 'event_msg', payload: { type: 'task_started' } }),
    JSON.stringify({ timestamp: '2026-12-24T05:19:46.000Z', type: 'turn_context', payload: { model: 'codex666ai/gpt-6.3-astra' } }),
  ].join('\n') + '\n';
  const activeChildA = [
    JSON.stringify({ timestamp: '2026-12-24T05:19:50.000Z', type: 'event_msg', payload: { type: 'task_started' } }),
    JSON.stringify({ timestamp: '2026-12-24T05:19:51.000Z', type: 'turn_context', payload: { model: 'cccccc/gpt-6.2-sol' } }),
  ].join('\n') + '\n';

  const codexHome = await mkdtemp(path.join(tmpdir(), 'magpie-p2-iso-'));
  t.after(() => rm(codexHome, { recursive: true, force: true }));
  const sessDir = path.join(codexHome, 'sessions');
  await mkdir(sessDir, { recursive: true });
  const fa = path.join(sessDir, 'a.jsonl');
  const fb = path.join(sessDir, 'b.jsonl');
  const fca = path.join(sessDir, 'child-a.jsonl');
  await writeFile(fa, activeA, 'utf8');
  await writeFile(fb, activeB, 'utf8');
  await writeFile(fca, activeChildA, 'utf8');
  const mtimeSec = now / 1000;
  await Promise.all([utimes(fa, mtimeSec, mtimeSec), utimes(fb, mtimeSec, mtimeSec), utimes(fca, mtimeSec, mtimeSec)]);

  const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  db.exec(`CREATE TABLE threads (
    id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
    cwd TEXT, title TEXT, name TEXT, model TEXT, tokens_used INTEGER, archived INTEGER,
    is_pinned INTEGER, attached_thread_parent_id TEXT
  )`);
  const ins = db.prepare(
    'INSERT INTO threads (id, rollout_path, created_at, updated_at, cwd, title, name, model, tokens_used, archived, is_pinned, attached_thread_parent_id) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  ins.run('thread-a', fa, 1, 100, 'E:\\w', 'Session A full', 'Session A', 'cccccc/gpt-6.2-sol', 10, 0, 0, null);
  ins.run('thread-child-a', fca, 1, 101, 'E:\\w', 'Subagent A', '', 'cccccc/gpt-6.2-sol', 10, 0, 0, 'thread-a');
  ins.run('thread-b', fb, 1, 200, 'E:\\w', 'Session B full', 'Session B', 'codex666ai/gpt-6.3-astra', 10, 0, 0, null);
  ins.run('thread-dup-old', fb, 1, 50, 'E:\\w', 'Dup full', 'Dup Name', 'codex666ai/gpt-6.3-astra', 10, 0, 0, null);
  ins.run('thread-dup-new', fa, 1, 300, 'E:\\w', 'Dup full', 'Dup Name', 'cccccc/gpt-6.2-sol', 10, 0, 0, null);
  db.close();

  // Duplicate unarchived thread names must resolve to the most recently updated thread.
  const dupCtx = await resolveThreadContext({ codexHome, title: 'Dup Name' });
  assert.equal(dupCtx?.id, 'thread-dup-new');

  // Only thread-a and its child subagent should be returned (NOT thread-b).
  const onlyA = await readThreadActivity({ codexHome, title: 'Session A', now, maxAgeMs: 180_000 });
  assert.deepEqual(onlyA.map(x => x.threadId).sort(), ['thread-a', 'thread-child-a']);

  // Another session's relay request MUST NOT show up on thread-a.
  const leaked = mergeLiveActivity({
    relayInFlight: [{ sessionId: 'thread-b', model: 'gpt-6.3-astra', phase: 'streaming', startedAt: now - 3000 }],
    jsonlActive: [],
    threadId: 'thread-a',
    domRunning: true,
    now,
  });
  assert.equal(leaked, null);

  // Idle composer (domRunning: false) hides untagged relay & JSONL active states.
  const idleGuard = mergeLiveActivity({
    relayInFlight: [{ sessionId: '', model: 'gpt-6.2-sol', phase: 'streaming', startedAt: now - 3000 }],
    jsonlActive: onlyA,
    threadId: 'thread-a',
    threadModel: 'gpt-6.2-sol',
    domRunning: false,
    now,
  });
  assert.equal(idleGuard, null);

  // Matching thread-a relay + child subagent reports extra: 1 accurately.
  const matched = mergeLiveActivity({
    relayInFlight: [
      { sessionId: 'thread-a', model: 'gpt-6.2-sol', phase: 'streaming', startedAt: now - 4000, estOutputTokens: 80 },
      { sessionId: 'thread-b', model: 'gpt-6.3-astra', phase: 'requesting', startedAt: now - 2000 },
    ],
    jsonlActive: onlyA,
    threadId: 'thread-a',
    childThreadIds: ['thread-child-a'],
    domRunning: true,
    now,
  });
  assert.equal(matched.model, 'gpt-6.2-sol');
  assert.equal(matched.phase, 'streaming');
  assert.equal(matched.extra, 1);

  // Completed receipt from thread-b MUST NOT show on thread-a.
  const wrongDone = mergeLiveActivity({
    relayInFlight: [],
    jsonlActive: [],
    lastCompleted: { sessionId: 'thread-b', model: 'gpt-6.3-astra', startedAt: now - 5000, endedAt: now - 1000, durationSec: 4, tokens: 900 },
    threadId: 'thread-a',
    domRunning: false,
    now,
  });
  assert.equal(wrongDone, null);
});

test('session-stats computes P2 tokens, P3 context split, and P4 timing metrics', async t => {
  const lines = [
    JSON.stringify({ timestamp: '2026-12-24T01:00:00.000Z', type: 'session_meta', payload: { id: 's1' } }),
    JSON.stringify({ timestamp: '2026-12-24T01:00:01.000Z', type: 'event_msg', payload: { type: 'task_started' } }),
    JSON.stringify({ timestamp: '2026-12-24T01:00:02.500Z', type: 'response_item', payload: { type: 'reasoning', summary: [] } }),
    JSON.stringify({ timestamp: '2026-12-24T01:00:04.000Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input: 'ls' } }),
    JSON.stringify({ timestamp: '2026-12-24T01:00:06.500Z', type: 'response_item', payload: { type: 'custom_tool_call_output', output: 'ok' } }),
    JSON.stringify({ timestamp: '2026-12-24T01:00:08.500Z', type: 'token_usage_record', payload: { usage: { input_tokens: 10000, output_tokens: 200 } } }),
    JSON.stringify({
      timestamp: '2026-12-24T01:00:08.600Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 10000, cached_input_tokens: 7500, output_tokens: 200, reasoning_output_tokens: 80, total_tokens: 10200 },
          last_token_usage: { input_tokens: 10000, output_tokens: 200, total_tokens: 10200 },
          model_context_window: 100000,
        },
      },
    }),
  ].join('\n') + '\n';

  const est = parseSessionJsonl(lines, null);
  assert.equal(est.turns, 1);
  assert.equal(est.steps, 1);
  assert.equal(est.totalTokens, 10200);
  assert.equal(est.uncachedInputTokens, 2500);
  assert.equal(est.cachedReadTokens, 7500);
  assert.equal(est.outputTokens, 200);
  assert.equal(est.cacheHitPct, 75);
  assert.equal(est.contextExact, false);
  assert.ok(est.avgTtftSec > 1 && est.avgTtftSec < 2);
  assert.ok(Math.abs(est.toolTimeSec - 2.5) < 0.05);

  const exact = parseSessionJsonl(lines, { instructionsBytes: 200, toolsBytes: 300, inputBytes: 500 });
  assert.equal(exact.contextExact, true);
  assert.equal(exact.systemTokens, 2000);
  assert.equal(exact.toolsTokens, 3000);
  assert.equal(exact.messagesTokens, 5000);

  const codexHome = await mkdtemp(path.join(tmpdir(), 'magpie-p2-stats-'));
  t.after(() => rm(codexHome, { recursive: true, force: true }));
  const sessDir = path.join(codexHome, 'sessions');
  await mkdir(sessDir, { recursive: true });
  const file = path.join(sessDir, 'st.jsonl');
  await writeFile(file, lines, 'utf8');
  makeDb(codexHome, [
    { id: 'st1', rollout_path: file, created_at: 1, updated_at: 2, cwd: 'E:\\w', title: '这是一个非常长的会话标题用于验证省略号前缀匹配逻辑', name: '', model: 'm', tokens_used: 10200, archived: 0, is_pinned: 0 },
  ]);
  const reader = createSessionStatsReader({ codexHome });
  const truncated = await reader.read('这是一个非常长的会话标题用于验证…');
  assert.ok(truncated);
  assert.equal(truncated.totalTokens, 10200);
});

test('assets save, cache, and clear wallpaper/splash images safely', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-p2-assets-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pngDataUrl = 'data:image/png;base64,' + Buffer.from('fake-png-bytes').toString('base64');
  await saveAsset(dir, 'wallpaper', pngDataUrl);
  assert.equal((await getAssetFlags(dir)).hasWallpaper, true);
  assert.equal((await getAssetFlags(dir)).hasSplash, false);
  assert.equal(await readAssetDataUrl(dir, 'wallpaper'), pngDataUrl);
  await clearAsset(dir, 'wallpaper');
  assert.equal((await getAssetFlags(dir)).hasWallpaper, false);
  assert.equal(await readAssetDataUrl(dir, 'wallpaper'), '');
  await assert.rejects(() => saveAsset(dir, 'wallpaper', 'data:text/html;base64,PGh0bWw+'));
});

test('cdp-runtime.js parses cleanly with zero syntax errors', async () => {
  const source = await getRuntimeSource();
  assert.ok(source.includes('__codexToolsUpdate'));
  assert.ok(source.includes('__codexToolsActivity'));
  assert.ok(source.includes('__codexToolsStats'));
  assert.ok(source.includes('codex-tools-status'));
  assert.ok(source.includes('codex-tools-usage'));
  assert.ok(source.includes('codex-tools-popover'));
  assert.ok(source.includes('codex-tools-wallpaper'));
  assert.ok(source.includes('codex-tools-splash'));
  assert.ok(source.includes('codex-tools-welcome'));
  assert.ok(source.includes('getComposerCard'));
  assert.ok(source.includes('ComposerLayoutRoot'));
  assert.ok(source.includes('isElementVisible'));
  assert.ok(source.includes('attributeFilter'));
  assert.ok(source.includes('__codexToolsTeardown'));
  assert.ok(source.includes('window.__codexToolsTeardown()'));
  assert.ok(!source.includes('renderKanbanDrawer'));
  assert.ok(!source.includes('↩ 回退到此轮前'));
  assert.ok(!source.includes('syncPromptChips'));
  assert.ok(!source.includes('decorateSidebar'));
  assert.doesNotThrow(() => new Function(source));
});

test('page-service authenticates and serves Phase 2 routes end-to-end', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-p2-api-'));
  const codexHome = await mkdtemp(path.join(tmpdir(), 'magpie-p2-apihome-'));
  t.after(() => Promise.all([
    rm(dir, { recursive: true, force: true }),
    rm(codexHome, { recursive: true, force: true }),
  ]));
  await writeFile(path.join(codexHome, 'config.toml'), 'model = "gpt-5"\n', 'utf8');
  await writeFile(path.join(dir, 'providers.json'), JSON.stringify({ providers: [] }));
  makeDb(codexHome, [
    { id: 't1', rollout_path: '', created_at: 1, updated_at: 2, cwd: 'E:\\work\\proj', title: 'Hello', name: '', model: 'gpt-5', tokens_used: 10, archived: 0, is_pinned: 0 },
  ]);

  const settingsFile = settingsPathFor(dir);
  const projectsStorePath = path.join(dir, 'codex-projects.json');
  const widget = { status: 'off', async apply() {} };
  const controls = createControls(dir, settingsFile, undefined, widget, { codexHome });
  const token = 'p2-token';
  const handler = createPageServiceHandler({ controls, pageToken: token, codexHome, trashDir: path.join(dir, 'trash'), projectsStorePath });
  const req = (p, method = 'GET', body) => handler(new Request('http://127.0.0.1' + p, {
    method,
    headers: { 'x-magpie-codex-tools': token, 'content-type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }));

  const enh = await (await req('/api/enhance', 'PUT', { theme: 'oled', accent: '#495dc3' })).json();
  assert.equal(enh.enhance.theme, 'oled');
  assert.equal(enh.enhance.accent, '#495dc3');
  assert.deepEqual(
    Object.keys(enh.enhance).sort(),
    [
      'accent',
      'activeThemeId',
      'appearance',
      'appearancePreset',
      'autoInject',
      'customCss',
      'requestStatus',
      'skinPaused',
      'splashDurationMs',
      'splashEnabled',
      'theme',
      'topOverview',
      'wallpaperBlur',
      'wallpaperEnabled',
      'wallpaperOpacity',
      'welcomeEnabled',
      'welcomeSubtitle',
      'welcomeTitle',
    ],
  );
  assert.equal('kanbanDrawer' in enh.enhance, false);

  const samplePng = 'data:image/png;base64,' + Buffer.from('tiny-png').toString('base64');
  const uploaded = await (await req('/api/assets/upload', 'POST', { kind: 'wallpaper', dataUrl: samplePng })).json();
  assert.equal(uploaded.hasWallpaper, true);
  assert.equal(uploaded.wallpaperUrl, samplePng);
  const fetched = await (await req('/api/assets')).json();
  assert.equal(fetched.hasWallpaper, true);
  const cleared = await (await req('/api/assets/clear', 'POST', { kind: 'wallpaper' })).json();
  assert.equal(cleared.hasWallpaper, false);

  assert.equal((await req('/api/codex-plugins')).status, 404);
  assert.equal((await req('/api/rewind/turns')).status, 404);
  assert.equal((await req('/api/rewind', 'POST', {})).status, 404);

  const taskRes = await (await req('/api/projects/task', 'POST', { cwd: 'E:\\work\\proj', title: '上线检查' })).json();
  assert.equal(taskRes.projects[0].tasks[0].title, '上线检查');
});

test('launcher watcher is passive and status reports concurrent normal Codex', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'magpie-p2-watch-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let cdpOpen = false;
  let normalProc = { pid: 100, createdAtMs: 1_000_000 };
  const terminated = [];
  const spawned = [];

  class FakeBridge {
    constructor(url) { this.url = url; this.connected = false; }
    async connect() { this.connected = true; }
    async pushState() {}
    async close() { this.connected = false; }
  }

  const launcher = createLauncher({
    dataDir,
    codexHome: dataDir,
    trashDir: path.join(dataDir, 'trash'),
    projectsStorePath: path.join(dataDir, 'p.json'),
    getSettings: async () => ({
      usage: false,
      cache: false,
      context: false,
      metrics: false,
      hotkey: false,
      enhance: { requestStatus: false, topOverview: false },
    }),
    deps: {
      attachTimeoutMs: 500,
      findCodexDesktop: async () => ({ executable: 'C:\\Codex\\ChatGPT.exe', appxPackage: null }),
      listCdpTargets: async () => (cdpOpen ? [{ type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9229/devtools/page/1' }] : []),
      findNormalCodexMainProcess: async () => normalProc,
      terminateProcessAndWait: async pid => { terminated.push(pid); normalProc = null; return true; },
      launchCodex: async opts => { spawned.push(opts); return { pid: 300 }; },
      CdpBridge: FakeBridge,
    },
  });

  // Pre-existing and freshly launched normal Codex processes must never be killed or relaunched.
  await launcher.startWatcher();
  await launcher.tickWatcher();
  normalProc = { pid: 200, createdAtMs: Date.now() };
  await launcher.tickWatcher();
  await launcher.tickWatcher();
  assert.deepEqual(terminated, []);
  assert.deepEqual(spawned, []);
  assert.equal((await launcher.status()).normalRunning, true);

  // A CDP instance may attach passively, while the separate normal instance is still reported.
  cdpOpen = true;
  await launcher.tickWatcher();
  const st = await launcher.status();
  assert.equal(st.instances.find(i => i.id === 'default').connected, true);
  assert.equal(st.normalRunning, true);
  assert.deepEqual(terminated, []);
  assert.deepEqual(spawned, []);
  launcher.stopWatcher();
});

test('launcher explicit restart closes every normal instance and launches once', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'magpie-p2-restart-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(path.join(dataDir, 'codex-cdp-profile'), { recursive: true });
  await writeFile(path.join(dataDir, 'codex-cdp-profile', 'Local State'), '{}', 'utf8');
  let cdpOpen = false;
  let normals = [];
  const terminated = [];
  const spawned = [];

  class FakeBridge {
    constructor() { this.connected = false; }
    async connect() { this.connected = true; }
    async pushState() {}
    async close() { this.connected = false; }
  }

  const launcher = createLauncher({
    dataDir,
    codexHome: dataDir,
    trashDir: path.join(dataDir, 'trash'),
    projectsStorePath: path.join(dataDir, 'p.json'),
    getSettings: async () => ({
      usage: false,
      cache: false,
      context: false,
      metrics: false,
      hotkey: false,
      enhance: { requestStatus: false, topOverview: false },
    }),
    deps: {
      attachTimeoutMs: 500,
      findCodexDesktop: async () => ({ executable: 'C:\\Codex\\ChatGPT.exe', appxPackage: null }),
      listCdpTargets: async () => (cdpOpen ? [{ type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9229/devtools/page/1' }] : []),
      findNormalCodexMainProcess: async () => normals[0] || null,
      terminateProcessAndWait: async pid => {
        terminated.push(pid);
        normals = normals.filter(item => item.pid !== pid);
        return true;
      },
      launchCodex: async opts => {
        spawned.push(opts);
        cdpOpen = true;
        return { method: 'mock', pid: 500 };
      },
      CdpBridge: FakeBridge,
    },
  });

  await launcher.startWatcher();
  normals = [
    { pid: 400, createdAtMs: Date.now() - 1000 },
    { pid: 401, createdAtMs: Date.now() - 900 },
  ];
  await launcher.tickWatcher();
  assert.deepEqual(terminated, []);
  assert.deepEqual(spawned, []);

  await assert.rejects(launcher.startInstance('default', { restart: false }), /重启并注入/);
  const res = await launcher.startInstance('default', { restart: true });
  assert.deepEqual(terminated, [400, 401]);
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0].args.some(a => a.startsWith('--user-data-dir=')));
  assert.ok(spawned[0].args.includes('--remote-debugging-port=9229'));
  assert.ok(spawned[0].args.includes('--remote-allow-origins=*'));
  assert.equal(res.attached, true);
  assert.equal(res.normalRunning, false);

  // Subsequent start requests only refresh the existing CDP bridge.
  const refreshed = await launcher.startInstance('default', { restart: true });
  assert.equal(refreshed.attached, true);
  assert.equal(refreshed.refreshed, true);
  assert.deepEqual(terminated, [400, 401]);
  assert.equal(spawned.length, 1);
  launcher.stopWatcher();
});

test('launcher serializes concurrent start requests for one instance', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'magpie-p2-serialized-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(path.join(dataDir, 'codex-cdp-profile'), { recursive: true });
  await writeFile(path.join(dataDir, 'codex-cdp-profile', 'Local State'), '{}', 'utf8');
  let cdpOpen = false;
  let normals = [{ pid: 410, createdAtMs: Date.now() - 500 }];
  const terminated = [];
  const spawned = [];
  const bridgeInstances = [];

  class FakeBridge {
    constructor() {
      this.connected = false;
      this.connectCalls = 0;
      this.reinjectCalls = 0;
      bridgeInstances.push(this);
    }
    async connect() { this.connected = true; this.connectCalls += 1; }
    async reinject() { this.reinjectCalls += 1; }
    async pushState() {}
    async close() { this.connected = false; }
  }

  const launcher = createLauncher({
    dataDir,
    codexHome: dataDir,
    trashDir: path.join(dataDir, 'trash'),
    projectsStorePath: path.join(dataDir, 'p.json'),
    getSettings: async () => ({
      usage: false,
      cache: false,
      context: false,
      metrics: false,
      hotkey: false,
      enhance: { requestStatus: false, topOverview: false },
    }),
    deps: {
      attachTimeoutMs: 500,
      findCodexDesktop: async () => ({ executable: 'C:\\Codex\\ChatGPT.exe', appxPackage: null }),
      listCdpTargets: async () => (cdpOpen ? [{ id: 'w1', type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9229/devtools/page/1' }] : []),
      findNormalCodexMainProcess: async () => normals[0] || null,
      terminateProcessAndWait: async pid => {
        terminated.push(pid);
        normals = normals.filter(item => item.pid !== pid);
        return true;
      },
      launchCodex: async opts => {
        spawned.push(opts);
        await new Promise(resolve => setTimeout(resolve, 40));
        cdpOpen = true;
        return { method: 'mock', pid: 600 };
      },
      CdpBridge: FakeBridge,
    },
  });

  const [first, second] = await Promise.all([
    launcher.startInstance('default', { restart: true }),
    launcher.startInstance('default', { restart: true }),
  ]);
  assert.equal(first.attached, true);
  assert.equal(second.attached, true);
  assert.equal(second.refreshed, true);
  assert.deepEqual(terminated, [410]);
  assert.equal(spawned.length, 1);
  assert.equal(bridgeInstances.length, 1);
  assert.equal(bridgeInstances[0].connectCalls, 1);
  assert.equal(bridgeInstances[0].reinjectCalls, 1);
  launcher.stopWatcher();
});

test('launcher attaches independent CdpBridge instances to multiple app:// targets on the same port', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'magpie-p2-multi-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const createdBridges = [];
  class FakeBridge {
    constructor(url) { this.url = url; this.connected = false; createdBridges.push(this); }
    async connect() { this.connected = true; }
    async pushState() {}
    async pushActivity() {}
    async pushStats() {}
    async notify() {}
    async close() { this.connected = false; }
  }

  const targets = [
    { id: 'win-1', type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9229/devtools/page/1' },
    { id: 'win-2', type: 'page', url: 'app://-/index.html?window=2', webSocketDebuggerUrl: 'ws://127.0.0.1:9229/devtools/page/2' },
  ];
  const launcher = createLauncher({
    dataDir,
    codexHome: dataDir,
    trashDir: path.join(dataDir, 'trash'),
    projectsStorePath: path.join(dataDir, 'p.json'),
    getEnhance: async () => ({ autoInject: true }),
    deps: {
      findCodexDesktop: async () => ({ executable: 'C:\\Codex\\ChatGPT.exe', appxPackage: null }),
      listCdpTargets: async () => targets,
      listCodexProcessPids: async () => new Set(),
      findNormalCodexMainProcess: async () => null,
      CdpBridge: FakeBridge,
    },
  });

  await launcher.startWatcher();
  await launcher.tickWatcher();
  assert.equal(createdBridges.length, 2);
  assert.deepEqual(createdBridges.map(b => b.url), targets.map(t => t.webSocketDebuggerUrl));
  assert.equal(launcher.hasConnectedBridge(), true);

  await launcher.stopInstance('default');
  assert.equal(launcher.hasConnectedBridge(), false);
  launcher.stopWatcher();
});

test('out-of-process launch script builders escape paths, args, and CODEX_HOME safely', () => {
  assert.equal(quoteWinArg('plain'), 'plain');
  assert.equal(quoteWinArg('--user-data-dir=C:\\Program Files\\My App'), '"--user-data-dir=C:\\Program Files\\My App"');
  assert.equal(quoteWinArg("O'Brien's dir"), '"O\'Brien\'s dir"');

  const explorerScript = buildExplorerLaunchScript({
    exe: "C:\\Program Files\\OpenAI\\ChatGPT.exe",
    args: ["--user-data-dir=C:\\Users\\O'Brien\\profile", '--remote-debugging-port=9229'],
  });
  assert.match(explorerScript, /FindWindowSW\(0, \$null, 8/);
  assert.match(explorerScript, /ShellExecute/);
  assert.match(explorerScript, /O''Brien/);

  const wmiScript = buildWmiLaunchScript({
    exe: 'C:\\Codex\\ChatGPT.exe',
    args: ['--remote-debugging-port=9331'],
    envOverrides: { CODEX_HOME: "C:\\Users\\O'Brien\\codex-home" },
  });
  assert.match(wmiScript, /Win32_Process/);
  assert.match(wmiScript, /EnvironmentVariables/);
  assert.match(wmiScript, /CODEX_HOME/);
  assert.match(wmiScript, /O''Brien/);
});

test('packaged Codex discovery selects the main execution alias and rejects helper aliases', () => {
  assert.match(buildAppxDiscoveryScript(), /Get-AppxPackageManifest/);
  assert.match(buildAppxDiscoveryScript(), /windows\.appExecutionAlias/);
  assert.match(buildAppxDiscoveryScript(), /ExecutionAlias/);

  const aliases = [
    {
      applicationId: 'App', appListEntry: '', appExecutable: 'app/ChatGPT.exe',
      extensionExecutable: '', effectiveExecutable: 'app/ChatGPT.exe', category: 'windows.appExecutionAlias',
      alias: 'chatgpt-desktop.exe',
    },
    {
      applicationId: 'Skydive', appListEntry: 'none', appExecutable: 'app/ChatGPT.exe',
      extensionExecutable: 'app/resources/skydive/Skydive.exe', effectiveExecutable: 'app/resources/skydive/Skydive.exe',
      category: 'windows.appExecutionAlias', alias: 'openai-skydive-taskbar.exe',
    },
    {
      applicationId: 'CodexChromeNativeHost', appListEntry: 'none', appExecutable: 'app/ChatGPT.exe',
      extensionExecutable: 'app/resources/plugins/chrome/extension-host.exe',
      effectiveExecutable: 'app/resources/plugins/chrome/extension-host.exe',
      category: 'windows.appExecutionAlias', alias: 'codex-chrome-native-host.exe',
    },
    {
      applicationId: 'CodexCoreCommandRunner', appListEntry: 'none', appExecutable: 'app/ChatGPT.exe',
      extensionExecutable: 'app/resources/codex-command-runner.exe',
      effectiveExecutable: 'app/resources/codex-command-runner.exe',
      category: 'windows.appExecutionAlias', alias: 'codex-core-command-runner.exe',
    },
  ];
  const registration = parseAppxDiscoveryOutput('\uFEFF' + JSON.stringify({ version: '26.1218.6710.0', aliases }));
  assert.deepEqual(registration, { version: '26.1218.6710.0', aliases });

  const localAppData = 'C:\\Users\\张 三\\AppData\\Local';
  const expected = path.win32.join(localAppData, 'Microsoft', 'WindowsApps', 'chatgpt-desktop.exe');
  assert.equal(
    selectCodexExecutionAlias(registration.aliases, { localAppData, exists: candidate => candidate === expected }),
    expected,
  );

  const futureAlias = 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\codex-future.exe';
  const futureRecord = [{
    applicationId: 'App', appListEntry: '', appExecutable: 'app/Codex.exe',
    extensionExecutable: '', effectiveExecutable: 'app\\Codex.exe', alias: 'codex-future.exe',
  }];
  assert.equal(
    selectCodexExecutionAlias(futureRecord, { localAppData: 'C:\\Users\\dev\\AppData\\Local', exists: candidate => candidate === futureAlias }),
    futureAlias,
  );

  const unsafe = [
    { ...aliases[1], effectiveExecutable: 'app/ChatGPT.exe' },
    { ...aliases[2], effectiveExecutable: 'app/ChatGPT.exe' },
    { ...aliases[3], effectiveExecutable: 'app/ChatGPT.exe' },
    { alias: '..\\evil.exe', effectiveExecutable: 'app/ChatGPT.exe' },
    { alias: 'evil.bat', effectiveExecutable: 'app/ChatGPT.exe' },
    { alias: 'desktop-helper.exe', effectiveExecutable: 'app/resources/helper.exe' },
    { alias: 'desktop-helper.exe', effectiveExecutable: 'app/ChatGPT.exe\\..\\resources\\helper.exe' },
  ];
  assert.equal(selectCodexExecutionAlias(unsafe, { localAppData, exists: () => true }), null);
});

test('Windows launch entry guards, path helpers, and the helper launch script are safe on other machines', () => {
  const protectedExe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1218.6710.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe';
  assert.equal(isProtectedWindowsAppsPath(protectedExe), true);
  assert.equal(isProtectedWindowsAppsPath('D:/Program Files/WindowsApps/OpenAI.Codex_1/app/ChatGPT.exe'), true);
  assert.equal(isProtectedWindowsAppsPath('C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps\\chatgpt-desktop.exe'), false);
  assert.equal(isProtectedWindowsAppsPath('C:\\Users\\a\\AppData\\Local\\Programs\\Codex\\Codex.exe'), false);
  assert.equal(isMainCodexExecutable('app/ChatGPT.exe'), true);
  assert.equal(isMainCodexExecutable('app\\Codex.exe'), true);
  assert.equal(isMainCodexExecutable('app/resources/Codex.exe'), false);
  assert.equal(isSafeExecutionAlias('chatgpt-desktop.exe'), true);
  assert.equal(isSafeExecutionAlias('../chatgpt-desktop.exe'), false);
  assert.equal(isSafeExecutionAlias('C:escape.exe'), false);
  assert.throws(() => assertSupportedCodexLaunchTarget(protectedExe), /WindowsApps/);
  assert.throws(() => assertSupportedCodexLaunchTarget(''), /启动入口/);
  assert.throws(() => buildExplorerLaunchScript({ exe: protectedExe, args: [] }), /WindowsApps/);
  assert.throws(() => buildWmiLaunchScript({ exe: protectedExe, args: [] }), /WindowsApps/);
  assert.throws(() => buildLaunchHelperScript({ exe: protectedExe, args: [] }), /WindowsApps/);

  assert.equal(windowsPowerShellPath({ SystemRoot: 'D:\\WinNT', windir: 'E:\\Ignored' }), 'D:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(windowsPowerShellPath({ windir: 'E:\\Win32\\' }), 'E:\\Win32\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(windowsPowerShellPath({}), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(windowsLocalAppData({ LOCALAPPDATA: 'D:\\Users\\张 三\\AppData\\Local' }, 'C:\\Users\\x'), 'D:\\Users\\张 三\\AppData\\Local');
  assert.equal(windowsLocalAppData({}, 'D:\\Users\\张 三'), 'D:\\Users\\张 三\\AppData\\Local');
  assert.equal(windowsLocalAppData({}, ''), '');

  const alias = 'C:\\Users\\张 三\\AppData\\Local\\Microsoft\\WindowsApps\\chatgpt-desktop.exe';
  const helperScript = buildLaunchHelperScript({
    exe: alias,
    args: ["--user-data-dir=C:\\Users\\O'Brien\\My Profile\\$weird", '--remote-debugging-port=9229', '--remote-allow-origins=*'],
    envOverrides: { CODEX_HOME: "C:\\Users\\O'Brien\\codex home" },
    resultPath: 'C:\\Temp\\result.json',
  });
  assert.match(helperScript, /System\.Diagnostics\.ProcessStartInfo/);
  assert.match(helperScript, /UseShellExecute = \$false/);
  assert.match(helperScript, /FileName = 'C:\\Users\\张 三\\AppData\\Local\\Microsoft\\WindowsApps\\chatgpt-desktop\.exe'/);
  assert.match(helperScript, /Arguments = '.*O''Brien.*My Profile.*\$weird.*--remote-debugging-port=9229.*'/);
  assert.match(helperScript, /EnvironmentVariables\['CODEX_HOME'\] = 'C:\\Users\\O''Brien\\codex home'/);
  assert.doesNotMatch(helperScript, /Win32_Process/);

  const explorerHelper = buildExplorerLaunchScript({
    exe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    args: ['-File', 'C:\\Users\\张 三\\AppData\\Local\\Temp\\launch helper.ps1'],
    show: 0,
  });
  assert.match(explorerHelper, /ShellExecute\('C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe', '.*launch helper\.ps1.*', .+, 0\)/);
});

test('findCodexDesktop prefers the packaged alias and falls back to standalone installs', async () => {
  const home = 'D:\\Users\\张 三';
  const localAppData = 'D:\\Users\\张 三\\AppData\\Local';
  const alias = path.win32.join(localAppData, 'Microsoft', 'WindowsApps', 'chatgpt-desktop.exe');
  const version = '26.1218.6710.0';
  const registration = { version, aliases: [{
    applicationId: 'App', appExecutable: 'app/ChatGPT.exe', effectiveExecutable: 'app/ChatGPT.exe',
    alias: 'chatgpt-desktop.exe',
  }] };
  const calls = [];
  const packaged = await findCodexDesktop({
    force: true,
    deps: {
      platform: 'win32',
      env: { SystemRoot: 'D:\\WinNT', LOCALAPPDATA: '' },
      homedir: () => home,
      existsSync: candidate => candidate === alias,
      runPowerShell: async (script, exe) => {
        calls.push({ script, exe });
        return JSON.stringify(registration);
      },
    },
  });
  assert.deepEqual(packaged, { executable: alias, appxPackage: { version, hasLaunchAlias: true } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].exe, 'D:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');

  const standalone = path.win32.join(localAppData, 'Programs', 'Codex', 'Codex.exe');
  const fallback = await findCodexDesktop({
    force: true,
    deps: {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', LOCALAPPDATA: localAppData },
      existsSync: candidate => candidate === standalone,
      runPowerShell: async () => { throw new Error('Appx unavailable'); },
    },
  });
  assert.deepEqual(fallback, { executable: standalone, appxPackage: null });

  const unreachable = await findCodexDesktop({
    force: true,
    deps: {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', LOCALAPPDATA: localAppData },
      existsSync: candidate => isProtectedWindowsAppsPath(candidate),
      runPowerShell: async () => JSON.stringify(registration),
    },
  });
  assert.deepEqual(unreachable, { executable: null, appxPackage: { version, hasLaunchAlias: true } });
});

test('findCodexDesktop recognizes Store packages whose launch aliases are only for helpers', async () => {
  const version = '26.1013.4894.0';
  const desktop = await findCodexDesktop({
    force: true,
    deps: {
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' },
      existsSync: candidate => candidate.endsWith('codex-chrome-native-host.exe'),
      runPowerShell: async () => JSON.stringify({
        version,
        aliases: [{
          applicationId: 'App',
          appExecutable: 'app/ChatGPT.exe',
          effectiveExecutable: 'app/resources/plugins/chrome/extension-host.exe',
          alias: 'codex-chrome-native-host.exe',
        }],
      }),
    },
  });
  assert.deepEqual(desktop, { executable: null, appxPackage: { version, hasLaunchAlias: false } });
});

test('launcher reports an installed Store desktop without a launch alias and leaves the running process alone', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'magpie-p2-store-desktop-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const launcher = createLauncher({
    dataDir,
    codexHome: dataDir,
    deps: {
      findCodexDesktop: async () => ({
        executable: null,
        appxPackage: { version: '26.1013.4894.0', hasLaunchAlias: false },
      }),
      listCdpTargets: async () => [],
      findNormalCodexMainProcess: async () => ({ pid: 123 }),
      terminateProcessAndWait: async () => assert.fail('the running desktop must not be stopped'),
    },
  });

  const status = await launcher.status();
  assert.equal(status.desktopDetected, true);
  assert.equal(status.available, false);
  assert.match(status.launchUnavailableReason, /26\.1013\.4894\.0.*Microsoft Store.*更新/);
  await assert.rejects(launcher.startInstance('default', { restart: true }), /Microsoft Store.*更新/);
});

test('launcher uses launchCodex with envOverrides only for isolated instances and stopInstance never kills', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'magpie-p2-oop-'));
  const codexHome = await mkdtemp(path.join(tmpdir(), 'magpie-p2-oophome-'));
  t.after(() => Promise.all([
    rm(dataDir, { recursive: true, force: true }),
    rm(codexHome, { recursive: true, force: true }),
  ]));
  const calls = [];
  let killCount = 0;
  let cdpPortOpen = 0;

  class FakeBridge {
    constructor() { this.connected = false; }
    async connect() { this.connected = true; }
    async pushState() {}
    async pushActivity() {}
    async pushStats() {}
    async notify() {}
    async close() { this.connected = false; }
  }

  const launcher = createLauncher({
    dataDir,
    codexHome,
    trashDir: path.join(dataDir, 'trash'),
    projectsStorePath: path.join(dataDir, 'p.json'),
    getEnhance: async () => ({ autoInject: false }),
    deps: {
      attachTimeoutMs: 500,
      findCodexDesktop: async () => ({ executable: 'C:\\Codex\\ChatGPT.exe', appxPackage: null }),
      listCdpTargets: async port => (port === cdpPortOpen ? [{ id: 'w1', type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/page/1` }] : []),
      listCodexProcessPids: async () => new Set(),
      findNormalCodexMainProcess: async () => null,
      launchCodex: async opts => {
        calls.push(opts);
        const portArg = opts.args.find(a => a.startsWith('--remote-debugging-port='));
        cdpPortOpen = Number(portArg.split('=')[1]);
        return { method: 'mock', pid: 1234, child: { pid: 1234, once() {}, on() {}, kill() { killCount += 1; } } };
      },
      CdpBridge: FakeBridge,
    },
  });

  await launcher.startInstance('default');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].envOverrides, null);
  await launcher.stopInstance('default');
  assert.equal(killCount, 0);

  const created = await launcher.createInstance({ name: 'Iso', model: 'gpt-5' });
  const custom = created.instances.find(i => !i.builtin);
  await launcher.startInstance(custom.id);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].envOverrides?.CODEX_HOME);
  await launcher.stopInstance(custom.id);
  assert.equal(killCount, 0);
  launcher.stopWatcher();
});

test('overview parser aggregates codex-only usage, deduplicates shared wallets, and handles partial failures', async t => {
  const csv = [
    'time,agent,provider,model,input_tokens,output_tokens,cache_write_tokens,cache_read_tokens,reasoning_tokens,cost_usd,duration_ms,ttft_ms,status,error,session',
    '2026-12-24T10:00:00+08:00,codex,codex666ai,"gpt-6.3,astra",1000,200,0,9000,50,1.25,6000,2000,200,false,s1',
    '2026-12-24T10:01:00+08:00,codex,cccccc,gpt-6.2-sol,3000,100,0,7000,20,0.75,5000,1000,200,false,s2',
    '2026-12-24T10:02:00+08:00,codex,cccccc,gpt-6.2-sol,0,0,0,0,0,0,500,0,500,true,s2',
    '2026-12-24T10:03:00+08:00,antigravity,session-unknown,gemini-4,99999,9999,0,99999,0,99.0,1000,100,200,false,s9',
  ].join('\r\n') + '\r\n\r\n';

  const rows = parseUsageCsv(csv);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].model, 'gpt-6.3,astra');

  const today = aggregateCodexToday(rows, { now: Date.parse('2026-12-24T12:00:00+08:00') });
  assert.equal(today.calls, 3);
  assert.equal(today.errorCalls, 1);
  assert.equal(today.sessionCount, 2);
  assert.equal(today.uncachedInputTokens, 4000);
  assert.equal(today.cacheReadTokens, 16000);
  assert.equal(today.outputTokens, 300);
  assert.equal(today.reasoningTokens, 70);
  assert.equal(today.totalTokens, 20300);
  assert.equal(today.cacheHitPct, 80);
  assert.equal(today.costUsd, 2.0);
  assert.equal(today.avgTtftSec, 1.5);
  assert.equal(today.avgTps, 38); // 300 / ((4000 + 4000) / 1000) = 37.5 -> 38
  assert.deepEqual(today.providers.map(p => p.id), ['codex666ai', 'cccccc']);
  assert.equal(today.providers[0].cacheHitPct, 90);
  assert.equal(today.providers[1].errorCalls, 1);
  assert.equal(today.models.length, 2);

  const rawQuotas = {
    data: [
      { provider: 'stepfun-cn', name: 'StepFun', kind: 'balance', balance: '¥0.00', windows: [] },
      { provider: 'codex666ai', name: 'codex666ai', kind: 'balance', user: 'gpt', balance: '$241.32', sharedBalance: 'gpt', windows: [], last: true },
      { provider: 'codex666ai', name: 'codex666ai', kind: 'balance', user: '生图', balance: '$241.32', sharedBalance: 'gpt', windows: [] },
      { provider: 'cccccc', name: 'cccccc', kind: 'balance', user: 'gpt', balance: '$150.24', sharedBalance: 'gpt', windows: [] },
      { provider: 'cccccc', name: 'cccccc', kind: 'balance', user: '生图', balance: '$150.24', sharedBalance: 'gpt', windows: [] },
      { provider: 'codex', name: 'ChatGPT', kind: 'subscription', plan: 'free', user: 'a@b.com', windows: [{ name: '30 days', used: 2, remaining: 98 }] },
      { provider: 'codex', name: 'ChatGPT', kind: 'subscription', plan: 'plus', user: 'c@d.com', windows: [{ name: '30 days', used: 10, remaining: 90 }] },
    ],
  };
  const quotas = normalizeQuotas(rawQuotas, { activeProviders: ['cccccc', 'codex666ai'] });
  assert.equal(quotas.filter(q => q.provider === 'codex666ai').length, 1);
  assert.equal(quotas.filter(q => q.provider === 'cccccc').length, 1);
  assert.equal(quotas.filter(q => q.provider === 'codex').length, 2);
  assert.equal(quotas[0].provider, 'cccccc');
  assert.equal(quotas[1].provider, 'codex666ai');
  assert.equal(quotas[quotas.length - 1].provider, 'stepfun-cn');

  // Reader caches for TTL, bypasses on force, and survives partial failures.
  let clock = 1000;
  let usageCalls = 0;
  let quotaCalls = 0;
  let failQuotas = false;
  const reader = createOverviewReader({
    getRelayStatus: async () => ({ summary: { enabledCount: 2, bypassedCount: 0, compressed: 5, savedBytes: 4096, originalBytes: 10000 } }),
    deps: {
      now: () => clock,
      ttlMs: 30_000,
      fetchUsageCsv: async () => { usageCalls += 1; return csv; },
      fetchQuotas: async () => {
        quotaCalls += 1;
        if (failQuotas) throw new Error('quota down');
        return rawQuotas;
      },
    },
  });

  const first = await reader.read();
  assert.equal(usageCalls, 1);
  assert.equal(quotaCalls, 1);
  assert.equal(first.today.totalTokens, 20300);
  assert.equal(first.relay.savedBytes, 4096);

  clock += 5_000;
  await reader.read();
  assert.equal(usageCalls, 1);
  assert.equal(quotaCalls, 1);

  failQuotas = true;
  const forced = await reader.read({ force: true });
  assert.equal(usageCalls, 2);
  assert.equal(quotaCalls, 2);
  assert.equal(forced.quotasError, 'quota down');
  assert.equal(forced.quotas.length, 5); // kept last good quotas
  assert.equal(forced.today.totalTokens, 20300);

  // Config default/persist + /api/overview route
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-p2-ov-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = settingsPathFor(dir);
  assert.equal((await readSettings(file)).enhance.topOverview, true);

  const controls = createControls(dir, file);
  await controls.updateEnhance({ topOverview: false });
  assert.equal((await readSettings(file)).enhance.topOverview, false);

  const token = 'ov-tok';
  const handler = createPageServiceHandler({ controls, pageToken: token, overviewReader: reader });
  assert.equal((await handler(new Request('http://127.0.0.1/api/overview'))).status, 403);
  const res = await handler(new Request('http://127.0.0.1/api/overview?force=1', {
    headers: { 'x-magpie-codex-tools': token },
  }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.today.calls, 3);
  assert.equal(usageCalls, 3);

  // CDP runtime sanity checks
  const src = await getRuntimeSource();
  for (const needle of [
    'codex-tools-topbar',
    'codex-tools-overview-pop',
    '__codexToolsOverview',
    'windowControlsOverlay',
    'refresh_overview',
    'no-drag',
  ]) {
    assert.ok(src.includes(needle), `cdp-runtime.js missing ${needle}`);
  }
});

test('launcher startInstance reinjects existing connected bridges and reports refreshed/attached', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'magpie-p2-reinject-'));
  const codexHome = await mkdtemp(path.join(tmpdir(), 'magpie-p2-reinject-home-'));
  t.after(() => Promise.all([
    rm(dataDir, { recursive: true, force: true }),
    rm(codexHome, { recursive: true, force: true }),
  ]));

  const bridges = [];
  let targets = [
    { id: 'w1', type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9229/page/1' },
  ];

  class FakeBridge {
    constructor(url) {
      this.url = url;
      this.connected = false;
      this.connectCalls = 0;
      this.reinjectCalls = 0;
      bridges.push(this);
    }
    async connect() { this.connected = true; this.connectCalls += 1; }
    async reinject() { this.reinjectCalls += 1; }
    async pushState() {}
    async pushActivity() {}
    async pushStats() {}
    async pushOverview() {}
    async notify() {}
    async close() { this.connected = false; }
  }

  const launcher = createLauncher({
    dataDir,
    codexHome,
    trashDir: path.join(dataDir, 'trash'),
    projectsStorePath: path.join(dataDir, 'p.json'),
    getEnhance: async () => ({ autoInject: false }),
    deps: {
      findCodexDesktop: async () => ({ executable: 'C:\\Codex\\ChatGPT.exe', appxPackage: null }),
      listCdpTargets: async port => (port === 9229 ? targets : []),
      listCodexProcessPids: async () => new Set(),
      findNormalCodexMainProcess: async () => null,
      CdpBridge: FakeBridge,
    },
  });

  const first = await launcher.startInstance('default');
  assert.equal(first.attached, true);
  assert.equal(first.refreshed, true);
  assert.equal(bridges.length, 1);
  assert.equal(bridges[0].connectCalls, 1);
  assert.equal(bridges[0].reinjectCalls, 0);

  // Add a second window and refresh injection: w1 must reinject, w2 must connect.
  targets = [
    ...targets,
    { id: 'w2', type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9229/page/2' },
  ];
  const second = await launcher.startInstance('default');
  assert.equal(second.attached, true);
  assert.equal(second.refreshed, true);
  assert.equal(bridges.length, 2);
  assert.equal(bridges[0].reinjectCalls, 1);
  assert.equal(bridges[1].connectCalls, 1);
  assert.equal(bridges[1].reinjectCalls, 0);

  await launcher.stopInstance('default');
  launcher.stopWatcher();
});

test('session-stats serializes concurrent reads and deduplicates repeated token_count heartbeats', async t => {
  const codexHome = await mkdtemp(path.join(tmpdir(), 'magpie-p2-stats-race-'));
  t.after(() => rm(codexHome, { recursive: true, force: true }));
  const sessDir = path.join(codexHome, 'sessions', '2026');
  await mkdir(sessDir, { recursive: true });
  const rollout = path.join(sessDir, 's.jsonl');
  const lines = [
    JSON.stringify({ timestamp: '2026-12-24T01:00:00.000Z', type: 'event_msg', payload: { type: 'task_started' } }),
    JSON.stringify({ timestamp: '2026-12-24T01:00:02.000Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec' } }),
    JSON.stringify({ timestamp: '2026-12-24T01:00:05.000Z', type: 'response_item', payload: { type: 'custom_tool_call_output', output: 'ok' } }),
    JSON.stringify({ timestamp: '2026-12-24T01:00:10.000Z', type: 'event_msg', payload: { type: 'token_count', info: { model_context_window: 100000, last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, total_tokens: 1100 }, total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, total_tokens: 1100 } } } }),
    // Duplicate heartbeat with identical total_tokens must not increment steps.
    JSON.stringify({ timestamp: '2026-12-24T01:00:11.000Z', type: 'event_msg', payload: { type: 'token_count', info: { model_context_window: 100000, last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, total_tokens: 1100 }, total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, total_tokens: 1100 } } } }),
    JSON.stringify({ timestamp: '2026-12-24T01:00:15.000Z', type: 'event_msg', payload: { type: 'task_started' } }),
    JSON.stringify({ timestamp: '2026-12-24T01:00:25.000Z', type: 'event_msg', payload: { type: 'token_count', info: { model_context_window: 100000, last_token_usage: { input_tokens: 2000, cached_input_tokens: 1600, output_tokens: 200, total_tokens: 2200 }, total_token_usage: { input_tokens: 3000, cached_input_tokens: 2400, output_tokens: 300, total_tokens: 3300 } } } }),
  ];
  await writeFile(rollout, lines.join('\n') + '\n', 'utf8');
  makeDb(codexHome, [
    { id: 's-race', rollout_path: rollout, created_at: 1, updated_at: 2, cwd: 'E:\\w', title: 'Race Title', name: 'Race Title', model: 'm', tokens_used: 3300, archived: 0, is_pinned: 0 },
  ]);

  const reader = createSessionStatsReader({ codexHome });
  const results = await Promise.all([
    reader.read('Race Title'),
    reader.read('Race Title'),
    reader.read('Race Title'),
  ]);
  for (const res of results) {
    assert.equal(res.turns, 2);
    assert.equal(res.steps, 2);
    assert.equal(res.totalTokens, 3300);
    assert.equal(res.toolTimeSec, 3);
    assert.equal(res.modelTimeSec, 15);
  }
});

test('cdp-runtime mounts status and welcome above composer dock queue slots and keeps usage bar below card', async () => {
  const vm = await import('node:vm');
  const src = await getRuntimeSource();
  assert.ok(src.includes('function getComposerDock('));

  function makeEl(tag, { id = '', className = '', display = 'block', width = 736, height = 40 } = {}) {
    const el = {
      tagName: tag.toUpperCase(),
      id,
      className,
      children: [],
      parentElement: null,
      style: { setProperty() {}, removeProperty() {} },
      dataset: {},
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        toggle(c, on) { if (on === undefined) { if (this._set.has(c)) this._set.delete(c); else this._set.add(c); } else if (on) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); },
      },
      _text: '',
      _attrs: {},
      _display: display,
      _width: width,
      _height: height,
      get isConnected() { return true; },
      get textContent() { return this._text; },
      set textContent(v) { this._text = String(v ?? ''); },
      get firstElementChild() { return this.children[0] || null; },
      get nextElementSibling() {
        if (!this.parentElement) return null;
        const i = this.parentElement.children.indexOf(this);
        return i >= 0 ? (this.parentElement.children[i + 1] || null) : null;
      },
      get previousElementSibling() {
        if (!this.parentElement) return null;
        const i = this.parentElement.children.indexOf(this);
        return i > 0 ? this.parentElement.children[i - 1] : null;
      },
      get nextSibling() { return this.nextElementSibling; },
      appendChild(child) {
        if (child.parentElement) child.parentElement.removeChild(child);
        child.parentElement = this;
        this.children.push(child);
        return child;
      },
      append(...nodes) { for (const n of nodes) this.appendChild(typeof n === 'string' ? { nodeType: 3, textContent: n, parentElement: null, remove() {} } : n); },
      prepend(child) { this.insertBefore(child, this.firstElementChild); },
      insertBefore(child, ref) {
        if (child.parentElement) child.parentElement.removeChild(child);
        child.parentElement = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        child.parentElement = null;
        return child;
      },
      remove() { this.parentElement?.removeChild(this); },
      replaceChildren(...nodes) {
        for (const c of this.children) c.parentElement = null;
        this.children = [];
        this.append(...nodes);
      },
      setAttribute(k, v) { this._attrs[k] = String(v); },
      getAttribute(k) { return this._attrs[k] || null; },
      removeAttribute(k) { delete this._attrs[k]; },
      addEventListener() {},
      removeEventListener() {},
      contains(node) {
        let cur = node;
        while (cur) { if (cur === this) return true; cur = cur.parentElement; }
        return false;
      },
      getBoundingClientRect() {
        return { x: 0, y: 0, width: this._width, height: this._height, top: 0, left: 0, right: this._width, bottom: this._height };
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = node => {
          for (const c of (node.children || [])) {
            if (!c.tagName) continue;
            if (sel === '.ct-st-label' && c.className === 'ct-st-label') out.push(c);
            else if (sel === '.ct-st-meta' && c.className === 'ct-st-meta') out.push(c);
            else if (sel.includes('ComposerLayoutRoot') && String(c.className).includes('ComposerLayoutRoot')) out.push(c);
            else if (sel === 'button' && c.tagName === 'BUTTON') out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
    };
    return el;
  }

  function runScenario({ withQueueSlots }) {
    const body = makeEl('body', { width: 1200, height: 800 });
    const head = makeEl('head');
    const docEl = makeEl('html', { width: 1200, height: 800 });
    docEl.append(head, body);

    const dock = makeEl('div', { className: 'min-w-0', width: 736, height: 180 });
    const queue1 = makeEl('div', { className: 'queue-slot-1', width: 736, height: 40 });
    const queue2 = makeEl('div', { className: 'queue-slot-2', width: 736, height: 40 });
    const composerWrap = makeEl('div', { className: 'flex flex-col', width: 736, height: 100 });
    const contents = makeEl('div', { className: 'contents', display: 'contents', width: 0, height: 0 });
    const rel = makeEl('div', { className: 'relative', width: 736, height: 100 });
    const card = makeEl('div', { className: 'ComposerLayoutRoot-test', width: 736, height: 98 });
    const stopBtn = makeEl('button', { width: 28, height: 28 });
    stopBtn.setAttribute('aria-label', '停止');
    card.appendChild(stopBtn);

    rel.appendChild(card);
    contents.appendChild(rel);
    composerWrap.appendChild(contents);
    if (withQueueSlots) dock.append(queue1, queue2, composerWrap);
    else dock.appendChild(composerWrap);
    body.appendChild(dock);

    const findById = (node, id) => {
      if (node.id === id) return node;
      for (const c of (node.children || [])) {
        if (!c.tagName) continue;
        const hit = findById(c, id);
        if (hit) return hit;
      }
      return null;
    };

    const windowObj = {
      innerWidth: 1200,
      innerHeight: 800,
      matchMedia: () => ({ matches: false }),
      addEventListener() {},
      removeEventListener() {},
    };
    const documentObj = {
      body,
      head,
      documentElement: docEl,
      getElementById: id => findById(docEl, id),
      querySelector: sel => docEl.querySelector(sel),
      querySelectorAll: sel => docEl.querySelectorAll(sel),
      createElement: tag => makeEl(tag),
      createElementNS: (_ns, tag) => makeEl(tag),
      createTextNode: txt => ({ nodeType: 3, textContent: txt, parentElement: null, remove() {} }),
      addEventListener() {},
      removeEventListener() {},
    };

    vm.runInNewContext(src, {
      window: windowObj,
      document: documentObj,
      navigator: {},
      getComputedStyle: el => ({ display: el._display || 'block', backgroundColor: 'rgb(20, 20, 24)' }),
      MutationObserver: class { observe() {} disconnect() {} },
      setTimeout: () => 0,
      clearTimeout() {},
      setInterval: () => 0,
      clearInterval() {},
    });

    windowObj.__codexToolsUpdate({
      widget: { usage: true, cache: true, context: true, metrics: true, hotkey: false },
      enhance: { requestStatus: true, topOverview: false, welcomeEnabled: true, welcomeTitle: 'Hi' },
      activity: { phase: 'requesting', label: '正在请求', model: 'gpt-6.3-astra', startedAt: Date.now() - 5000 },
      stats: { turns: 1, steps: 2, speed: 60, totalTokens: 1000, cacheHitPct: 50, contextPct: 10 },
    });

    const res = {
      dockIds: dock.children.map(c => c.id || c.className),
      relIds: rel.children.map(c => c.id || c.className),
    };
    windowObj.__codexToolsTeardown();
    return res;
  }

  const withSlots = runScenario({ withQueueSlots: true });
  assert.deepEqual(withSlots.dockIds, [
    'codex-tools-welcome',
    'codex-tools-status',
    'queue-slot-1',
    'queue-slot-2',
    'flex flex-col',
  ]);
  assert.deepEqual(withSlots.relIds, [
    'ComposerLayoutRoot-test',
    'codex-tools-usage',
  ]);

  const withoutSlots = runScenario({ withQueueSlots: false });
  assert.deepEqual(withoutSlots.relIds, [
    'codex-tools-welcome',
    'codex-tools-status',
    'ComposerLayoutRoot-test',
    'codex-tools-usage',
  ]);
});
