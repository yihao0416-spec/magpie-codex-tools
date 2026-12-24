import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveCodexHome } from './codex-config.mjs';
import {
  CdpBridge as DefaultCdpBridge,
  findCodexExecutable as defaultFindCodexExecutable,
  findNormalCodexMainProcess as defaultFindNormalCodexMainProcess,
  launchCodexOutOfProcess as defaultLaunchCodexOutOfProcess,
  listCdpTargets as defaultListCdpTargets,
  listCodexProcessPids as defaultListCodexProcessPids,
  terminateProcessAndWait as defaultTerminateProcessAndWait,
} from './cdp-client.mjs';
import { mergeLiveActivity, readThreadActivity, resolveThreadContext } from './activity.mjs';
import { readAssetDataUrl } from './assets.mjs';
import { createSessionStatsReader } from './session-stats.mjs';

const DEFAULT_PORT = 9229;
const BASE_ISOLATED_PORT = 9331;
const SAFE_INSTANCE_ID = /^[a-zA-Z0-9_-]+$/;
const TAKEOVER_COOLDOWN_MS = 20_000;
const FRESH_LAUNCH_MAX_AGE_MS = 25_000;

async function readInstancesFile(filePath) {
  try {
    const data = JSON.parse(await readFile(filePath, 'utf8'));
    return Array.isArray(data?.instances) ? data.instances : [];
  } catch {
    return [];
  }
}

async function writeInstancesFile(filePath, instances) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, JSON.stringify({ instances }, null, 2) + '\n', 'utf8');
    await rename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

async function seedCdpProfileIfEmpty(targetDir) {
  await mkdir(targetDir, { recursive: true });
  if (existsSync(path.join(targetDir, 'Local State'))) return;
  const appData = process.env.APPDATA;
  if (!appData) return;
  const sourceDir = path.join(appData, 'Codex', 'web', 'Codex');
  if (!existsSync(sourceDir)) return;
  const items = [
    'Local State',
    'browser-sidebar-page-states.json',
    path.join('Default', 'Preferences'),
    path.join('Default', 'Local Storage'),
    path.join('Default', 'IndexedDB'),
  ];
  for (const rel of items) {
    const src = path.join(sourceDir, rel);
    const dst = path.join(targetDir, rel);
    if (!existsSync(src)) continue;
    try {
      await mkdir(path.dirname(dst), { recursive: true });
      await cp(src, dst, { recursive: true, force: false });
    } catch {}
  }
}

export async function prepareIsolatedConfig({ instance, baseCodexHome }) {
  const codexHome = instance.codexHome;
  await mkdir(codexHome, { recursive: true });
  await mkdir(instance.userDataDir, { recursive: true });
  const configPath = path.join(codexHome, 'config.toml');
  if (existsSync(configPath)) return configPath;

  const lines = [];
  if (instance.model) lines.push(`model = "${instance.model.replace(/["\\\r\n]/g, '')}"`);
  lines.push('model_provider = "magpie"');
  lines.push('');
  lines.push('[model_providers.magpie]');
  lines.push(`name = "${(instance.name || 'Magpie').replace(/["\\\r\n]/g, '')}"`);
  lines.push('base_url = "http://127.0.0.1:3425/v1"');
  lines.push('wire_api = "responses"');
  lines.push('requires_openai_auth = false');
  lines.push('');

  if (baseCodexHome) {
    try {
      const base = await readFile(path.join(baseCodexHome, 'config.toml'), 'utf8');
      for (const l of base.split(/\r?\n/)) {
        if (/^\s*(localeOverride|appearanceTheme|model_reasoning_effort)\s*=/.test(l)) {
          lines.unshift(l);
        }
      }
    } catch {}
  }

  await writeFile(configPath, lines.join('\n'), 'utf8');
  return configPath;
}

export function createLauncher({
  dataDir,
  codexHome,
  trashDir,
  projectsStorePath,
  getSettings,
  getEnhance,
  getRelayInFlight,
  getLastCompleted,
  getLastBreakdown,
  getOverview,
  onToggleUsage,
  deps = {},
} = {}) {
  void trashDir;
  void projectsStorePath;
  const findCodexExecutable = deps.findCodexExecutable ?? defaultFindCodexExecutable;
  const listCdpTargets = deps.listCdpTargets ?? defaultListCdpTargets;
  const listCodexProcessPids = deps.listCodexProcessPids ?? defaultListCodexProcessPids;
  const findNormalCodexMainProcess = deps.findNormalCodexMainProcess ?? defaultFindNormalCodexMainProcess;
  const terminateProcessAndWait = deps.terminateProcessAndWait ?? defaultTerminateProcessAndWait;
  const launchCodex = deps.launchCodex ?? (deps.spawn
    ? async ({ exe, args, envOverrides }) => {
        const child = deps.spawn(exe, args, {
          env: { ...process.env, ...(envOverrides || {}) },
          detached: true,
          windowsHide: false,
          stdio: 'ignore',
        });
        child?.unref?.();
        return { method: 'spawn', pid: Number(child?.pid) || 0, child };
      }
    : defaultLaunchCodexOutOfProcess);
  const CdpBridge = deps.CdpBridge ?? DefaultCdpBridge;
  const now = deps.now ?? (() => Date.now());
  const watchIntervalMs = deps.watchIntervalMs ?? 2500;
  const attachTimeoutMs = deps.attachTimeoutMs ?? 18000;

  const instancesFile = path.join(dataDir, 'codex-instances.json');
  const instancesRoot = path.join(dataDir, 'codex-instances');
  // Chromium 136+ refuses --remote-debugging-port on the default user-data-dir.
  const defaultUserDataDir = path.join(dataDir, 'codex-cdp-profile');
  const bridges = new Map(); // bridgeKey (`${instanceId}:${targetKey}`) -> CdpBridge
  const bridgeContexts = new Map(); // bridgeKey -> { title, running }
  const statsReaders = new Map(); // bridgeKey -> SessionStatsReader
  const lastActivityKeys = new Map(); // bridgeKey -> serialized activity
  const lastStatsKeys = new Map(); // bridgeKey -> serialized stats
  const lastOverviewKeys = new Map(); // bridgeKey -> serialized overview
  const procs = new Map(); // instanceId -> ChildProcess

  // Auto-watcher state: pre-existing PIDs are snapshotted so live sessions are never killed.
  let seenPids = new Set();
  let watching = false;
  let watchTimer = null;
  let ticking = false;
  let lastTakeoverAt = 0;
  let lastTakeoverError = '';
  let activityTimer = null;
  let activityTickCount = 0;

  const home = () => resolveCodexHome(codexHome);

  async function readCurrentSettings() {
    if (typeof getSettings === 'function') return await getSettings();
    const enhance = typeof getEnhance === 'function' ? await getEnhance() : {};
    return { usage: false, cache: true, context: true, metrics: true, hotkey: true, enhance };
  }

  async function buildAssets(enhance) {
    const wallpaperUrl = enhance?.wallpaperEnabled
      ? await readAssetDataUrl(dataDir, 'wallpaper').catch(() => '')
      : '';
    const splashUrl = (enhance?.welcomeEnabled || enhance?.splashEnabled)
      ? await readAssetDataUrl(dataDir, 'splash').catch(() => '')
      : '';
    return { wallpaperUrl, splashUrl };
  }

  function getStatsReader(instanceId) {
    let reader = statsReaders.get(instanceId);
    if (!reader) {
      reader = createSessionStatsReader({ codexHome: home() });
      statsReaders.set(instanceId, reader);
    }
    return reader;
  }

  function getBridgeContext(instanceId) {
    return bridgeContexts.get(instanceId) || { title: '', running: null };
  }

  async function buildStatsFor(instanceId, settings, threadCtx) {
    const cur = settings || await readCurrentSettings();
    if (!cur?.usage) return null;
    const ctx = getBridgeContext(instanceId);
    if (!ctx.title) return null;
    const resolved = threadCtx !== undefined ? threadCtx : await resolveThreadContext({ codexHome: home(), title: ctx.title });
    const breakdown = typeof getLastBreakdown === 'function' ? (getLastBreakdown(resolved?.id || '') || null) : null;
    return getStatsReader(instanceId).read(ctx.title, breakdown).catch(() => null);
  }

  async function buildActivityFor(instanceId, settings, threadCtx) {
    const cur = settings || await readCurrentSettings();
    if (cur?.enhance?.requestStatus === false) return null;
    const ctx = getBridgeContext(instanceId);
    const resolved = threadCtx !== undefined ? threadCtx : await resolveThreadContext({ codexHome: home(), title: ctx.title });
    const childThreadIds = resolved ? resolved.children.map(c => c.id) : [];
    const sessionIds = resolved ? [resolved.id, ...childThreadIds] : [];
    const jsonlActive = resolved
      ? await readThreadActivity({ codexHome: home(), threadContext: resolved }).catch(() => [])
      : [];
    const relayInFlight = typeof getRelayInFlight === 'function' ? (getRelayInFlight() || []) : [];
    const lastCompleted = typeof getLastCompleted === 'function' ? (getLastCompleted(sessionIds) || null) : null;
    return mergeLiveActivity({
      relayInFlight,
      jsonlActive,
      lastCompleted,
      threadId: resolved?.id || '',
      childThreadIds,
      threadModel: resolved?.model || '',
      domRunning: ctx.running,
    });
  }

  function syncActivityTimer() {
    if (bridges.size > 0 && !activityTimer) {
      activityTickCount = 0;
      activityTimer = setInterval(() => {
        pushActivityToAll().catch(() => {});
        activityTickCount += 1;
        if (activityTickCount % 2 === 0) pushStatsToAll().catch(() => {});
        if (activityTickCount % 33 === 0) pushOverviewToAll().catch(() => {});
      }, 900);
      activityTimer.unref?.();
    } else if (bridges.size === 0 && activityTimer) {
      clearInterval(activityTimer);
      activityTimer = null;
      lastActivityKeys.clear();
      lastStatsKeys.clear();
      lastOverviewKeys.clear();
    }
  }

  async function buildInjectState(instanceId = 'default') {
    const settings = await readCurrentSettings();
    const enhance = settings?.enhance || {};
    const widget = {
      usage: Boolean(settings?.usage),
      cache: settings?.cache !== false,
      context: settings?.context !== false,
      metrics: settings?.metrics !== false,
      hotkey: settings?.hotkey !== false,
    };
    const ctx = getBridgeContext(instanceId);
    const threadCtx = ctx.title ? await resolveThreadContext({ codexHome: home(), title: ctx.title }) : null;
    const [assets, activity, stats, overview] = await Promise.all([
      buildAssets(enhance),
      buildActivityFor(instanceId, settings, threadCtx),
      buildStatsFor(instanceId, settings, threadCtx),
      enhance?.topOverview !== false && typeof getOverview === 'function'
        ? getOverview({ force: false }).catch(() => null)
        : Promise.resolve(null),
    ]);
    return { widget, enhance, assets, activity, stats, overview };
  }

  async function handleHostEvent(instanceId, payload) {
    if (!payload || typeof payload.action !== 'string') return;
    if (payload.action === 'context' || payload.action === 'title') {
      const prev = getBridgeContext(instanceId);
      const nextTitle = typeof payload.title === 'string' ? payload.title.trim() : '';
      const nextRunning = payload.action === 'context'
        ? (typeof payload.running === 'boolean' ? payload.running : null)
        : prev.running;
      bridgeContexts.set(instanceId, { title: nextTitle, running: nextRunning });
      await Promise.all([
        pushStatsFor(instanceId, { force: true }).catch(() => {}),
        pushActivityFor(instanceId, { force: true }).catch(() => {}),
      ]);
      return;
    }
    if (payload.action === 'refresh_overview') {
      const force = payload.force === true;
      if (force) {
        await pushOverviewToAll({ force: true, refresh: true }).catch(() => {});
      } else {
        await pushOverviewFor(instanceId, { force: true, refresh: false }).catch(() => {});
      }
      return;
    }
    if (payload.action === 'toggle_usage') {
      await onToggleUsage?.();
    }
  }

  function isInstanceConnected(instanceId) {
    const prefix = instanceId + ':';
    for (const [key, bridge] of bridges) {
      if (key.startsWith(prefix) && bridge?.connected) return true;
    }
    return false;
  }

  function cleanupBridge(bridgeKey) {
    bridges.delete(bridgeKey);
    bridgeContexts.delete(bridgeKey);
    lastActivityKeys.delete(bridgeKey);
    lastStatsKeys.delete(bridgeKey);
    lastOverviewKeys.delete(bridgeKey);
    statsReaders.delete(bridgeKey);
  }

  async function attachCdp(instanceId, port, { reinject = false } = {}) {
    const targets = await listCdpTargets(port);
    if (!targets.length) return null;
    const appTargets = targets.filter(t => String(t.url || '').startsWith('app://'));
    const chosen = appTargets.length ? appTargets : [targets[0]];
    const prefix = instanceId + ':';

    for (const target of chosen) {
      const targetKey = String(target.id || target.webSocketDebuggerUrl || '0');
      const bridgeKey = prefix + targetKey;
      const existing = bridges.get(bridgeKey);
      if (existing?.connected) {
        if (!reinject) continue;
        try {
          const state = await buildInjectState(bridgeKey);
          if (typeof existing.reinject === 'function') await existing.reinject(state);
          else await existing.pushState?.(state);
          lastActivityKeys.set(bridgeKey, JSON.stringify(state.activity ?? null));
          lastStatsKeys.set(bridgeKey, JSON.stringify(state.stats ?? null));
          lastOverviewKeys.set(bridgeKey, JSON.stringify(state.overview ?? null));
        } catch {}
        continue;
      }

      const bridge = new CdpBridge(target.webSocketDebuggerUrl, {
        onHostEvent: payload => handleHostEvent(bridgeKey, payload),
        onClose: () => {
          if (bridges.get(bridgeKey) === bridge) cleanupBridge(bridgeKey);
          syncActivityTimer();
        },
      });
      try {
        const state = await buildInjectState(bridgeKey);
        await bridge.connect(state);
        bridges.set(bridgeKey, bridge);
        lastActivityKeys.set(bridgeKey, JSON.stringify(state.activity ?? null));
        lastStatsKeys.set(bridgeKey, JSON.stringify(state.stats ?? null));
        lastOverviewKeys.set(bridgeKey, JSON.stringify(state.overview ?? null));
        syncActivityTimer();
      } catch {}
    }

    for (const [key, bridge] of bridges) {
      if (key.startsWith(prefix) && bridge?.connected) return bridge;
    }
    return null;
  }

  async function waitAndAttach(instanceId, port, timeoutMs = attachTimeoutMs) {
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      const bridge = await attachCdp(instanceId, port).catch(() => null);
      if (bridge) return bridge;
      await new Promise(r => setTimeout(r, 350));
    }
    return null;
  }

  function trackChild(id, child) {
    procs.set(id, child);
    if (Number.isInteger(child?.pid) && child.pid > 0) seenPids.add(child.pid);
    child.once?.('exit', () => {
      if (procs.get(id) === child) procs.delete(id);
    });
    child.on?.('error', () => {
      if (procs.get(id) === child) procs.delete(id);
    });
  }

  async function tickWatcher() {
    if (ticking) return;
    ticking = true;
    try {
      // 1. Always passively attach to ALL open CDP targets on port 9229 (including newly opened windows).
      const targets = await listCdpTargets(DEFAULT_PORT);
      if (targets.length > 0) {
        await attachCdp('default', DEFAULT_PORT).catch(() => {});
        return;
      }
      if (isInstanceConnected('default')) return;

      // 2. Check auto-inject setting before inspecting processes.
      const enhance = (await readCurrentSettings())?.enhance || {};
      const currentPids = await listCodexProcessPids();

      // Prune exited PIDs so closing and later reopening Codex triggers takeover.
      for (const pid of [...seenPids]) {
        if (!currentPids.has(pid)) seenPids.delete(pid);
      }

      if (enhance?.autoInject === false) {
        for (const pid of currentPids) seenPids.add(pid);
        return;
      }

      const newPids = [...currentPids].filter(pid => !seenPids.has(pid));
      if (!newPids.length) return;

      // Record immediately so we never re-trigger on the same launch attempt.
      for (const pid of currentPids) seenPids.add(pid);
      if (now() - lastTakeoverAt < TAKEOVER_COOLDOWN_MS) return;

      const normal = await findNormalCodexMainProcess();
      if (!normal) return;
      // Safety guard: only take over genuinely fresh launches, never long-running chats.
      if (normal.createdAtMs > 0 && (now() - normal.createdAtMs) > FRESH_LAUNCH_MAX_AGE_MS) return;

      const exe = await findCodexExecutable();
      if (!exe) return;

      lastTakeoverAt = now();
      lastTakeoverError = '';
      await terminateProcessAndWait(normal.pid);
      await seedCdpProfileIfEmpty(defaultUserDataDir);

      const launched = await launchCodex({
        exe,
        args: [
          `--user-data-dir=${defaultUserDataDir}`,
          `--remote-debugging-port=${DEFAULT_PORT}`,
          '--remote-allow-origins=*',
        ],
        envOverrides: null,
      });
      if (launched?.child) trackChild('default', launched.child);
      if (Number.isInteger(launched?.pid) && launched.pid > 0) seenPids.add(launched.pid);

      const bridge = await waitAndAttach('default', DEFAULT_PORT, attachTimeoutMs);
      for (const pid of await listCodexProcessPids().catch(() => [])) seenPids.add(pid);
      if (bridge) {
        await bridge.notify?.('Codex 工具已自动注入');
      } else {
        lastTakeoverError = '未能连接调试端口 9229';
      }
    } catch (err) {
      lastTakeoverError = err?.message || '自动注入失败';
    } finally {
      ticking = false;
    }
  }

  async function startWatcher() {
    if (watching) return;
    watching = true;
    try {
      seenPids = new Set(await listCodexProcessPids());
    } catch {
      seenPids = new Set();
    }
    // Immediate passive attach check if Codex is already listening on 9229.
    const targets = await listCdpTargets(DEFAULT_PORT);
    if (targets.length > 0) {
      await attachCdp('default', DEFAULT_PORT).catch(() => {});
    }
    watchTimer = setInterval(() => { tickWatcher().catch(() => {}); }, watchIntervalMs);
    watchTimer.unref?.();
  }

  function stopWatcher() {
    watching = false;
    if (watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
    if (activityTimer) {
      clearInterval(activityTimer);
      activityTimer = null;
    }
  }

  async function getAllInstanceDefs() {
    const custom = await readInstancesFile(instancesFile);
    return [
      { id: 'default', name: '主实例（默认配置）', providerId: '', model: '', port: DEFAULT_PORT, builtin: true, codexHome: home(), userDataDir: defaultUserDataDir },
      ...custom.map(item => ({ ...item, builtin: false })),
    ];
  }

  async function status() {
    const exe = await findCodexExecutable();
    const enhance = (await readCurrentSettings())?.enhance || {};
    const defs = await getAllInstanceDefs();
    const instances = await Promise.all(defs.map(async def => {
      const targets = await listCdpTargets(def.port);
      const cdpReady = targets.length > 0;
      if (cdpReady) {
        attachCdp(def.id, def.port).catch(() => {});
      }
      const connected = isInstanceConnected(def.id);
      return {
        id: def.id,
        name: def.name,
        providerId: def.providerId || '',
        model: def.model || '',
        port: def.port,
        builtin: Boolean(def.builtin),
        running: cdpReady || procs.has(def.id),
        connected,
        cdpReady,
      };
    }));
    const defInst = instances.find(i => i.id === 'default');
    const normalRunning = Boolean(
      defInst && !defInst.connected && !defInst.cdpReady && (await findNormalCodexMainProcess()),
    );
    return {
      executable: exe,
      available: Boolean(exe),
      autoInject: enhance?.autoInject !== false,
      normalRunning,
      lastTakeoverError,
      instances,
    };
  }

  async function startInstance(id = 'default', { restart = false } = {}) {
    const defs = await getAllInstanceDefs();
    const def = defs.find(d => d.id === id);
    if (!def) throw new Error('未找到指定实例。');

    if ((await listCdpTargets(def.port)).length > 0) {
      const bridge = await attachCdp(def.id, def.port, { reinject: true });
      if (!bridge) await pushStateToAll();
      const st = await status();
      return { ...st, attached: Boolean(bridge), refreshed: Boolean(bridge) };
    }

    if (def.builtin) {
      const normal = await findNormalCodexMainProcess();
      if (normal) {
        if (!restart) {
          throw new Error('检测到普通模式 Codex 正在运行，请点击「重启并注入」以启用 CDP 增强。');
        }
        lastTakeoverAt = now();
        lastTakeoverError = '';
        await terminateProcessAndWait(normal.pid);
      }
    }

    const exe = await findCodexExecutable({ force: true });
    if (!exe) throw new Error('未找到 Codex 桌面版可执行文件（OpenAI.Codex）。');

    const args = [
      `--user-data-dir=${def.userDataDir}`,
      `--remote-debugging-port=${def.port}`,
      '--remote-allow-origins=*',
    ];
    let envOverrides = null;
    if (!def.builtin) {
      await prepareIsolatedConfig({ instance: def, baseCodexHome: home() });
      envOverrides = { CODEX_HOME: def.codexHome };
    } else {
      await seedCdpProfileIfEmpty(def.userDataDir);
    }

    const launched = await launchCodex({ exe, args, envOverrides });
    if (launched?.child) trackChild(def.id, launched.child);
    if (Number.isInteger(launched?.pid) && launched.pid > 0) seenPids.add(launched.pid);

    const bridge = await waitAndAttach(def.id, def.port, attachTimeoutMs);
    for (const pid of await listCodexProcessPids().catch(() => [])) seenPids.add(pid);
    const st = await status();
    return { ...st, attached: Boolean(bridge) };
  }

  async function stopInstance(id = 'default') {
    const prefix = id + ':';
    const matching = [...bridges.entries()].filter(([key]) => key.startsWith(prefix));
    for (const [key, bridge] of matching) {
      await bridge.close().catch(() => {});
      cleanupBridge(key);
    }
    if (matching.length) syncActivityTimer();
    procs.delete(id);
    return status();
  }

  async function createInstance({ name, providerId = '', model = '' } = {}) {
    const cleanName = typeof name === 'string' ? name.trim().slice(0, 48) : '';
    if (!cleanName) throw new Error('请输入实例名称。');
    const custom = await readInstancesFile(instancesFile);
    if (custom.length >= 10) throw new Error('最多创建 10 个隔离实例。');

    const usedPorts = new Set([DEFAULT_PORT, ...custom.map(i => Number(i.port))]);
    let port = BASE_ISOLATED_PORT;
    while (usedPorts.has(port)) port += 1;

    const id = 'inst-' + randomUUID().slice(0, 8);
    const baseDir = path.join(instancesRoot, id);
    const instance = {
      id,
      name: cleanName,
      providerId: typeof providerId === 'string' ? providerId.trim().slice(0, 64) : '',
      model: typeof model === 'string' ? model.trim().slice(0, 120) : '',
      port,
      codexHome: path.join(baseDir, 'codex-home'),
      userDataDir: path.join(baseDir, 'user-data'),
      createdAt: now(),
    };
    custom.push(instance);
    await writeInstancesFile(instancesFile, custom);
    await prepareIsolatedConfig({ instance, baseCodexHome: home() });
    return status();
  }

  async function deleteInstance(id) {
    if (!id || id === 'default' || !SAFE_INSTANCE_ID.test(id)) {
      throw new Error('无法删除默认主实例或无效实例。');
    }
    await stopInstance(id);
    const custom = await readInstancesFile(instancesFile);
    const target = custom.find(i => i.id === id);
    const next = custom.filter(i => i.id !== id);
    await writeInstancesFile(instancesFile, next);
    if (target?.codexHome) {
      await rm(path.dirname(target.codexHome), { recursive: true, force: true }).catch(() => {});
    }
    return status();
  }

  async function pushActivityFor(instanceId, { force = false } = {}) {
    const bridge = bridges.get(instanceId);
    if (!bridge?.connected) return;
    const settings = await readCurrentSettings();
    const activity = await buildActivityFor(instanceId, settings);
    const key = JSON.stringify(activity ?? null);
    if (!force && key === lastActivityKeys.get(instanceId)) return;
    lastActivityKeys.set(instanceId, key);
    await bridge.pushActivity(activity);
  }

  async function pushActivityToAll({ force = false } = {}) {
    if (!bridges.size) return;
    await Promise.all([...bridges.keys()].map(id => pushActivityFor(id, { force })));
  }

  async function pushStatsFor(instanceId, { force = false } = {}) {
    const bridge = bridges.get(instanceId);
    if (!bridge?.connected) return;
    const settings = await readCurrentSettings();
    const stats = await buildStatsFor(instanceId, settings);
    const key = JSON.stringify(stats ?? null);
    if (!force && key === lastStatsKeys.get(instanceId)) return;
    lastStatsKeys.set(instanceId, key);
    await bridge.pushStats(stats);
  }

  async function pushStatsToAll({ force = false } = {}) {
    if (!bridges.size) return;
    await Promise.all([...bridges.keys()].map(id => pushStatsFor(id, { force })));
  }

  async function pushOverviewFor(instanceId, { force = false, refresh = false } = {}) {
    const bridge = bridges.get(instanceId);
    if (!bridge?.connected) return;
    const settings = await readCurrentSettings();
    const overview = settings?.enhance?.topOverview !== false && typeof getOverview === 'function'
      ? await getOverview({ force: refresh }).catch(() => null)
      : null;
    const key = JSON.stringify(overview ?? null);
    if (!force && key === lastOverviewKeys.get(instanceId)) return;
    lastOverviewKeys.set(instanceId, key);
    await bridge.pushOverview(overview);
  }

  async function pushOverviewToAll({ force = false, refresh = false } = {}) {
    if (!bridges.size) return;
    if (refresh && typeof getOverview === 'function') {
      const settings = await readCurrentSettings();
      const overview = settings?.enhance?.topOverview !== false
        ? await getOverview({ force: true }).catch(() => null)
        : null;
      const key = JSON.stringify(overview ?? null);
      await Promise.all([...bridges.entries()].map(async ([id, bridge]) => {
        if (!bridge?.connected) return;
        if (!force && key === lastOverviewKeys.get(id)) return;
        lastOverviewKeys.set(id, key);
        await bridge.pushOverview(overview);
      }));
      return;
    }
    await Promise.all([...bridges.keys()].map(id => pushOverviewFor(id, { force, refresh: false })));
  }

  async function pushStateToAll() {
    if (!bridges.size) return;
    await Promise.all([...bridges.entries()].map(async ([id, bridge]) => {
      const state = await buildInjectState(id);
      lastActivityKeys.set(id, JSON.stringify(state.activity ?? null));
      lastStatsKeys.set(id, JSON.stringify(state.stats ?? null));
      lastOverviewKeys.set(id, JSON.stringify(state.overview ?? null));
      await bridge.pushState(state);
    }));
  }

  function hasConnectedBridge() {
    for (const bridge of bridges.values()) {
      if (bridge?.connected) return true;
    }
    return false;
  }

  return {
    status,
    startInstance,
    stopInstance,
    createInstance,
    deleteInstance,
    pushStateToAll,
    pushActivityToAll,
    pushStatsToAll,
    pushOverviewToAll,
    hasConnectedBridge,
    startWatcher,
    stopWatcher,
    tickWatcher,
  };
}
