import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSettings, settingsPathFor, VALID_PROVIDER_ID } from './config.mjs';
import { clearAsset, getAssetFlags, readAssetDataUrl, saveAsset } from './assets.mjs';
import { resolveCodexHome } from './codex-config.mjs';
import { createControls, switches } from './controls.mjs';
import { relayController } from './relay.mjs';
import { deleteSessions, listSessions, purgeTrash, restoreSessions } from './sessions.mjs';
import { runCleanup, scanCleanup } from './cleanup.mjs';
import { addTask, deleteTask, listProjects, openProjectFolder, updateTask, upsertProject } from './projects.mjs';
import { createLauncher } from './launcher.mjs';
import { createOverviewReader } from './overview.mjs';
import { APPEARANCE_PRESETS, DEFAULT_APPEARANCE } from './appearance.mjs';
import { createThemeStore } from './themes.mjs';
import { getShortcutStatus, installShortcut, removeShortcut } from './shortcut.mjs';

const DEFAULT_PORT = 43177;
const SERVICE_NAME = 'magpie-codex-tools';
const pageFiles = new Map([
  ['/', ['app.html', 'text/html; charset=utf-8']],
  ['/app.html', ['app.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
]);

let started = null;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, PUT, POST, OPTIONS',
      'access-control-allow-headers': 'Content-Type, X-Magpie-Codex-Tools',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
  });
}

async function readJsonBody(request, maxBytes = 65536) {
  const raw = await request.text();
  if (raw.length > maxBytes) {
    const err = new Error('请求内容过大。');
    err.status = 413;
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('无效的 JSON 请求。');
    err.status = 400;
    throw err;
  }
}

export function createPageServiceHandler({
  controls,
  pageToken,
  ready = Promise.resolve(),
  trashDir,
  codexHome,
  projectsStorePath,
  launcher,
  dataDir,
  overviewReader,
  themeStore,
  shortcutOps,
}) {
  let queue = ready;
  const checkAuth = request => Boolean(pageToken && request.headers.get('x-magpie-codex-tools') === pageToken);
  const checkImageAuth = (request, url) => checkAuth(request) || Boolean(pageToken && url.searchParams.get('token') === pageToken);
  const home = () => resolveCodexHome(codexHome);
  const resolveDataDir = () => dataDir || (projectsStorePath ? path.dirname(projectsStorePath) : path.dirname(trashDir || process.cwd()));
  const shortcuts = shortcutOps || {
    status: () => getShortcutStatus(),
    install: opts => installShortcut(opts),
    remove: opts => removeShortcut(opts),
  };
  const assetPayload = async () => {
    const dir = resolveDataDir();
    const [flags, wallpaperUrl, splashUrl] = await Promise.all([
      getAssetFlags(dir),
      readAssetDataUrl(dir, 'wallpaper').catch(() => ''),
      readAssetDataUrl(dir, 'splash').catch(() => ''),
    ]);
    return { ...flags, wallpaperUrl, splashUrl };
  };
  const applyLocalTheme = async (id, { keepAppearance = false } = {}) => {
    if (!themeStore) throw Object.assign(new Error('主题服务未就绪。'), { status: 503 });
    const theme = await themeStore.getLocal(id);
    if (!theme) throw Object.assign(new Error('未找到指定的本地主题。'), { status: 404 });
    const patch = {
      activeThemeId: theme.id,
      skinPaused: false,
      wallpaperEnabled: true,
      ...(keepAppearance ? {} : { appearance: theme.appearance }),
    };
    const config = await controls.updateEnhance(patch);
    const themes = await themeStore.listLocal();
    return { theme, themes, config, message: `已应用主题「${theme.name}」` };
  };
  const binaryImage = ({ data, mime }, cacheHeader = 'private, max-age=300') => new Response(data, {
    status: 200,
    headers: {
      'content-type': mime,
      'cache-control': cacheHeader,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
  });

  return async function handle(request) {
    const url = new URL(request.url);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return json({ error: '无效地址。' }, 400);
    if (request.method === 'OPTIONS') return json({});
    if (request.method === 'GET' && url.pathname === '/health') return json({ service: SERVICE_NAME, version: 7 });

    if (url.pathname.startsWith('/api/')) {
      const localCoverMatch = request.method === 'GET' ? /^\/api\/themes\/local\/([^/]+)\/cover$/.exec(url.pathname) : null;
      const marketThumbMatch = request.method === 'GET' ? /^\/api\/themes\/market\/thumb\/([^/]+)$/.exec(url.pathname) : null;
      if (localCoverMatch || marketThumbMatch) {
        if (!checkImageAuth(request, url)) {
          return json({ error: '服务已重新启动，正在重新连接。' }, 403);
        }
        if (!themeStore) return json({ error: '主题服务未就绪。' }, 503);
        try {
          if (localCoverMatch) {
            return binaryImage(await themeStore.readLocalCover(decodeURIComponent(localCoverMatch[1])));
          }
          return binaryImage(await themeStore.fetchMarketThumbnail(decodeURIComponent(marketThumbMatch[1])), 'private, max-age=3600');
        } catch (error) {
          return json({ error: error.message || '读取主题预览图失败。' }, error.status || 404);
        }
      }

      if (!checkAuth(request)) {
        return json({ error: '服务已重新启动，正在重新连接。' }, 403);
      }

      if (url.pathname === '/api/config') {
        if (request.method === 'GET') {
          try { await queue; return json(await controls.state()); }
          catch { return json({ error: '无法读取插件设置，请检查本地数据目录。' }, 500); }
        }
        if (request.method !== 'PUT') return json({}, 405);
        let data;
        try { data = await readJsonBody(request, 512); }
        catch (err) { return json({ error: err.message }, err.status || 400); }

        const isProvider = data?.key === 'provider';
        if (isProvider) {
          if (typeof data.id !== 'string' || !VALID_PROVIDER_ID.test(data.id) || typeof data.value !== 'boolean') {
            return json({ error: '无效的供应商开关。' }, 400);
          }
        } else if (!switches.includes(data?.key) || typeof data.value !== 'boolean') {
          return json({ error: '无效的开关。' }, 400);
        }
        const pending = queue.then(() => controls.change(data.key, data.value, data.id));
        queue = pending.catch(() => {});
        try { return json(await pending); }
        catch (error) { return json({ error: error.message }, 409); }
      }

      if (url.pathname === '/api/compression/rebind' && request.method === 'POST') {
        const pending = queue.then(() => controls.rebindCompression());
        queue = pending.catch(() => {});
        try { return json(await pending); }
        catch (error) { return json({ error: error.message || '重新接入本地压缩端口失败。' }, 409); }
      }

      if (url.pathname === '/api/compression/reset-stats' && request.method === 'POST') {
        try { return json(await controls.resetCompressionStats()); }
        catch (error) { return json({ error: error.message || '清零统计失败。' }, 500); }
      }

      if (url.pathname === '/api/enhance' && request.method === 'PUT') {
        try {
          const data = await readJsonBody(request, 32768);
          return json(await controls.updateEnhance(data));
        } catch (error) {
          return json({ error: error.message || '保存增强配置失败。' }, error.status || 400);
        }
      }

      if (url.pathname === '/api/overview' && request.method === 'GET') {
        if (!overviewReader) return json({ error: '总览服务未就绪。' }, 503);
        try {
          return json(await overviewReader.read({ force: url.searchParams.get('force') === '1' }));
        } catch (error) {
          return json({ error: error.message || '读取今日总览失败。' }, 500);
        }
      }

      /* ---------- Local visual assets (wallpaper / splash) ---------- */
      if (url.pathname === '/api/assets' && request.method === 'GET') {
        try { return json(await assetPayload()); }
        catch (error) { return json({ error: error.message || '读取图片失败。' }, 500); }
      }
      if (url.pathname === '/api/assets/upload' && request.method === 'POST') {
        try {
          const data = await readJsonBody(request, 15 * 1024 * 1024);
          await saveAsset(resolveDataDir(), data?.kind, data?.dataUrl);
          await launcher?.pushStateToAll?.().catch(() => {});
          return json(await assetPayload());
        } catch (error) {
          return json({ error: error.message || '保存图片失败。' }, error.status || 400);
        }
      }
      if (url.pathname === '/api/assets/clear' && request.method === 'POST') {
        try {
          const data = await readJsonBody(request);
          await clearAsset(resolveDataDir(), data?.kind);
          await launcher?.pushStateToAll?.().catch(() => {});
          return json(await assetPayload());
        } catch (error) {
          return json({ error: error.message || '清除图片失败。' }, error.status || 400);
        }
      }

      /* ---------- D1 & D2 DreamSkin themes, local library & pause ---------- */
      if (url.pathname === '/api/themes/local' && request.method === 'GET') {
        if (!themeStore) return json({ error: '主题服务未就绪。' }, 503);
        try {
          const [themes, cfg] = await Promise.all([
            themeStore.listLocal(),
            controls ? controls.state() : Promise.resolve({ enhance: {} }),
          ]);
          return json({
            themes,
            activeThemeId: cfg?.enhance?.activeThemeId || '',
            skinPaused: cfg?.enhance?.skinPaused === true,
            presets: APPEARANCE_PRESETS,
            defaultAppearance: DEFAULT_APPEARANCE,
          });
        } catch (error) {
          return json({ error: error.message || '读取本地主题失败。' }, error.status || 500);
        }
      }
      if (url.pathname === '/api/themes/local/import' && request.method === 'POST') {
        if (!themeStore) return json({ error: '主题服务未就绪。' }, 503);
        try {
          const data = await readJsonBody(request, 45 * 1024 * 1024);
          if (typeof data?.base64 !== 'string' || !data.base64.trim()) {
            return json({ error: '请提供有效的 ZIP 文件内容。' }, 400);
          }
          const zipBuf = Buffer.from(data.base64.replace(/\s+/g, ''), 'base64');
          const res = await themeStore.importZipBuffer(zipBuf);
          return json({ ...res, message: `已导入主题「${res.theme.name}」` });
        } catch (error) {
          return json({ error: error.message || '导入主题包失败。' }, error.status || 400);
        }
      }
      if (url.pathname === '/api/themes/local/save-current' && request.method === 'POST') {
        if (!themeStore) return json({ error: '主题服务未就绪。' }, 503);
        try {
          const data = await readJsonBody(request);
          const cfg = controls ? await controls.state() : { enhance: {} };
          let wallpaperDataUrl = await readAssetDataUrl(resolveDataDir(), 'wallpaper').catch(() => '');
          let themeColors = {};
          if (!wallpaperDataUrl && cfg?.enhance?.activeThemeId) {
            const active = await themeStore.readActiveThemeRuntime(cfg.enhance.activeThemeId).catch(() => null);
            wallpaperDataUrl = active?.backgroundDataUrl || '';
            themeColors = active?.colors || {};
          }
          const res = await themeStore.saveCurrentAsTheme({
            name: data?.name,
            author: data?.author || '本地自定义',
            wallpaperDataUrl,
            appearance: data?.appearance || cfg?.enhance?.appearance,
            colors: themeColors,
          });
          return json({ ...res, message: `已将当前外观另存为「${res.theme.name}」` });
        } catch (error) {
          return json({ error: error.message || '另存主题失败。' }, error.status || 400);
        }
      }
      if (url.pathname === '/api/themes/local/apply' && request.method === 'POST') {
        try {
          const data = await readJsonBody(request);
          return json(await applyLocalTheme(data?.id, { keepAppearance: data?.keepAppearance === true }));
        } catch (error) {
          return json({ error: error.message || '应用主题失败。' }, error.status || 400);
        }
      }
      if (url.pathname === '/api/themes/local/delete' && request.method === 'POST') {
        if (!themeStore) return json({ error: '主题服务未就绪。' }, 503);
        try {
          const data = await readJsonBody(request);
          const id = data?.id;
          const res = await themeStore.deleteLocal(id);
          const cfg = controls ? await controls.state() : null;
          let updatedConfig = cfg;
          if (cfg?.enhance?.activeThemeId === id) {
            updatedConfig = await controls.updateEnhance({ activeThemeId: '' });
          }
          return json({ ...res, config: updatedConfig, message: '已删除本地主题。' });
        } catch (error) {
          return json({ error: error.message || '删除主题失败。' }, error.status || 400);
        }
      }
      if (url.pathname === '/api/themes/pause' && request.method === 'POST') {
        try {
          const data = await readJsonBody(request);
          const paused = data?.paused === true;
          const config = await controls.updateEnhance({ skinPaused: paused });
          return json({ config, paused, message: paused ? '已恢复 Codex 官方外观（配置已保留）' : '已恢复自定义皮肤外观' });
        } catch (error) {
          return json({ error: error.message || '切换外观状态失败。' }, error.status || 400);
        }
      }
      if (url.pathname === '/api/themes/market' && request.method === 'GET') {
        if (!themeStore) return json({ error: '主题服务未就绪。' }, 503);
        try {
          return json(await themeStore.listMarket({
            sort: url.searchParams.get('sort') || 'popular',
            offset: Number(url.searchParams.get('offset') || 0),
            q: url.searchParams.get('q') || '',
          }));
        } catch (error) {
          return json({ error: error.message || '读取 DreamSkin 市场失败。' }, error.status || 502);
        }
      }
      if (url.pathname === '/api/themes/market/download' && request.method === 'POST') {
        if (!themeStore) return json({ error: '主题服务未就绪。' }, 503);
        try {
          const data = await readJsonBody(request);
          const downloaded = await themeStore.downloadMarketTheme(data?.id);
          if (data?.apply === true) {
            const applied = await applyLocalTheme(downloaded.theme.id);
            return json({ ...downloaded, ...applied, message: `已下载并应用「${downloaded.theme.name}」` });
          }
          return json(downloaded);
        } catch (error) {
          return json({ error: error.message || '下载社区主题失败。' }, error.status || 502);
        }
      }

      /* ---------- D6 Windows enhanced launch shortcuts ---------- */
      if (url.pathname === '/api/shortcut' && request.method === 'GET') {
        try { return json(await shortcuts.status()); }
        catch (error) { return json({ error: error.message || '读取快捷方式状态失败。' }, 500); }
      }
      if (url.pathname === '/api/shortcut/install' && request.method === 'POST') {
        try {
          const data = await readJsonBody(request).catch(() => ({}));
          const userDataDir = launcher?.defaultUserDataDir || path.join(resolveDataDir(), 'codex-cdp-profile');
          return json(await shortcuts.install({ target: data?.target || 'both', userDataDir, port: 9229 }));
        } catch (error) {
          return json({ error: error.message || '创建增强启动快捷方式失败。' }, error.status || 400);
        }
      }
      if (url.pathname === '/api/shortcut/remove' && request.method === 'POST') {
        try {
          const data = await readJsonBody(request).catch(() => ({}));
          return json(await shortcuts.remove({ target: data?.target || 'both' }));
        } catch (error) {
          return json({ error: error.message || '移除快捷方式失败。' }, error.status || 400);
        }
      }

      /* ---------- Launcher & B5 multi-instance ---------- */
      if (url.pathname === '/api/launcher' && request.method === 'GET') {
        try { return json(await launcher.status()); }
        catch (error) { return json({ error: error.message || '读取启动状态失败。' }, 500); }
      }
      if (url.pathname === '/api/launcher/start' && request.method === 'POST') {
        try {
          const data = await readJsonBody(request).catch(() => ({}));
          return json(await launcher.startInstance(data?.id || 'default', { restart: data?.restart === true }));
        } catch (error) {
          return json({ error: error.message || '启动 Codex 失败。' }, 409);
        }
      }
      if (url.pathname === '/api/launcher/stop' && request.method === 'POST') {
        try {
          const data = await readJsonBody(request).catch(() => ({}));
          return json(await launcher.stopInstance(data?.id || 'default'));
        } catch (error) {
          return json({ error: error.message || '停止实例失败。' }, 409);
        }
      }
      if (url.pathname === '/api/launcher/instances' && request.method === 'POST') {
        try {
          const data = await readJsonBody(request);
          return json(await launcher.createInstance(data));
        } catch (error) {
          return json({ error: error.message || '创建隔离实例失败。' }, 409);
        }
      }
      if (url.pathname === '/api/launcher/instances/delete' && request.method === 'POST') {
        try {
          const data = await readJsonBody(request);
          return json(await launcher.deleteInstance(data?.id));
        } catch (error) {
          return json({ error: error.message || '删除实例失败。' }, 409);
        }
      }

      /* ---------- B7 Local project Kanban ---------- */
      if (url.pathname === '/api/projects' && request.method === 'GET') {
        try { return json(await listProjects({ codexHome: home(), storePath: projectsStorePath })); }
        catch (error) { return json({ error: error.message || '读取项目列表失败。' }, 500); }
      }
      if (url.pathname === '/api/projects/notes' && request.method === 'PUT') {
        try {
          const data = await readJsonBody(request);
          await upsertProject({ storePath: projectsStorePath, cwd: data?.cwd, name: data?.name, color: data?.color, notes: data?.notes });
          return json(await listProjects({ codexHome: home(), storePath: projectsStorePath }));
        } catch (error) {
          return json({ error: error.message || '保存项目备注失败。' }, 409);
        }
      }
      if (url.pathname === '/api/projects/task') {
        if (request.method === 'POST') {
          try {
            const data = await readJsonBody(request);
            await addTask({ storePath: projectsStorePath, cwd: data?.cwd, title: data?.title, detail: data?.detail, status: data?.status, priority: data?.priority });
            return json(await listProjects({ codexHome: home(), storePath: projectsStorePath }));
          } catch (error) {
            return json({ error: error.message || '添加任务失败。' }, 409);
          }
        }
        if (request.method === 'PUT') {
          try {
            const data = await readJsonBody(request);
            await updateTask({ storePath: projectsStorePath, cwd: data?.cwd, taskId: data?.taskId, title: data?.title, detail: data?.detail, status: data?.status, priority: data?.priority });
            return json(await listProjects({ codexHome: home(), storePath: projectsStorePath }));
          } catch (error) {
            return json({ error: error.message || '更新任务失败。' }, 409);
          }
        }
        return json({}, 405);
      }
      if (url.pathname === '/api/projects/task/delete' && request.method === 'POST') {
        try {
          const data = await readJsonBody(request);
          await deleteTask({ storePath: projectsStorePath, cwd: data?.cwd, taskId: data?.taskId });
          return json(await listProjects({ codexHome: home(), storePath: projectsStorePath }));
        } catch (error) {
          return json({ error: error.message || '删除任务失败。' }, 409);
        }
      }
      if (url.pathname === '/api/projects/open' && request.method === 'POST') {
        try {
          const data = await readJsonBody(request);
          return json(await openProjectFolder(data?.cwd));
        } catch (error) {
          return json({ error: error.message || '打开目录失败。' }, 409);
        }
      }

      /* ---------- A4 Sessions ---------- */
      if (url.pathname === '/api/sessions' && request.method === 'GET') {
        try { return json(await listSessions({ codexHome: home(), trashDir })); }
        catch (error) { return json({ error: error.message || '无法读取 Codex 会话列表。' }, 500); }
      }
      if (url.pathname === '/api/sessions/delete' && request.method === 'POST') {
        try {
          const data = await readJsonBody(request);
          return json(await deleteSessions({ codexHome: home(), trashDir, ids: data?.ids }));
        } catch (error) {
          return json({ error: error.message || '删除会话失败。' }, error.status || 409);
        }
      }
      if (url.pathname === '/api/sessions/restore' && request.method === 'POST') {
        try {
          const data = await readJsonBody(request);
          return json(await restoreSessions({ codexHome: home(), trashDir, trashIds: data?.trashIds }));
        } catch (error) {
          return json({ error: error.message || '还原会话失败。' }, error.status || 409);
        }
      }
      if (url.pathname === '/api/sessions/purge' && request.method === 'POST') {
        try {
          const data = await readJsonBody(request);
          const result = await purgeTrash({ trashDir, trashIds: data?.trashIds, all: data?.all === true });
          const listed = await listSessions({ codexHome: home(), trashDir });
          return json({ ...result, ...listed });
        } catch (error) {
          return json({ error: error.message || '清空回收站失败。' }, error.status || 409);
        }
      }

      /* ---------- A7 Cleanup ---------- */
      if (url.pathname === '/api/cleanup') {
        if (request.method === 'GET') {
          try { return json(await scanCleanup({ codexHome: home() })); }
          catch (error) { return json({ error: error.message || '扫描缓存失败。' }, 500); }
        }
        if (request.method === 'POST') {
          try {
            const data = await readJsonBody(request);
            return json(await runCleanup({ codexHome: home(), categories: data?.categories }));
          } catch (error) {
            return json({ error: error.message || '清理失败。' }, error.status || 409);
          }
        }
        return json({}, 405);
      }

      return json({ error: '未找到接口。' }, 404);
    }

    if (request.method === 'GET' && pageFiles.has(url.pathname)) {
      const [file, contentType] = pageFiles.get(url.pathname);
      try {
        const filePath = fileURLToPath(new URL('../page/' + file, import.meta.url));
        let content = await readFile(filePath);
        if (file === 'app.html') {
          content = Buffer.from(content.toString('utf8').replace('__MAGPIE_PAGE_TOKEN__', pageToken));
        }
        const headers = {
          'content-type': contentType,
          'cache-control': 'no-store',
          'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' " + url.origin + "; img-src 'self' data:; object-src 'none'; base-uri 'none'",
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
        };
        if (file !== 'app.html') headers['access-control-allow-origin'] = '*';
        return new Response(content, { headers });
      } catch {
        return json({ error: '插件页面文件读取失败。' }, 500);
      }
    }
    return json({ error: '未找到页面资源。' }, 404);
  };
}

function servicePort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT;
}

export async function startPageService(input, options = {}) {
  const port = servicePort(options?.port);
  if (port !== DEFAULT_PORT || started) return started;
  const settingsFile = settingsPathFor(input.directory);
  const dataDir = path.dirname(settingsFile);
  const trashDir = path.join(dataDir, 'codex-trash');
  const projectsStorePath = path.join(dataDir, 'codex-projects.json');
  let launcher;
  let controls;
  const relay = relayController(input.directory, {
    onActivityChange: () => launcher?.pushActivityToAll?.().catch(() => {}),
  });
  const overviewReader = createOverviewReader({
    getRelayStatus: () => relay.status(),
  });
  const themeStore = createThemeStore({ dataDir });
  launcher = createLauncher({
    dataDir,
    trashDir,
    projectsStorePath,
    themeStore,
    getSettings: () => readSettings(settingsFile),
    getRelayInFlight: () => relay.getInFlight(),
    getLastCompleted: ids => relay.getLastCompleted(ids),
    getLastBreakdown: id => relay.getLastBreakdown(id),
    getOverview: opts => overviewReader.read(opts),
    onToggleUsage: async () => {
      const cur = await readSettings(settingsFile);
      await controls.change('usage', !cur.usage);
    },
  });
  controls = createControls(input.directory, settingsFile, relay, null, {
    onEnhanceChange: () => launcher.pushStateToAll().catch(() => {}),
    onConfigChange: () => launcher.pushStateToAll().catch(() => {}),
    getWidgetStatus: usage => (!usage ? 'off' : launcher.hasConnectedBridge() ? 'visible' : 'waiting'),
  });
  const pageToken = randomBytes(32).toString('base64url');
  let ready;
  const handler = createPageServiceHandler({
    controls,
    pageToken,
    trashDir,
    projectsStorePath,
    dataDir,
    launcher,
    overviewReader,
    themeStore,
    ready: new Promise(resolve => { ready = resolve; }),
  });
  const start = () => {
    try {
      started = Bun.serve({ hostname: '127.0.0.1', port, idleTimeout: 150, fetch: handler });
      const shutdown = () => {
        relay.drain();
        try { started?.stop?.(false); } catch {}
      };
      process.once('SIGTERM', shutdown);
      process.once('SIGINT', shutdown);
      controls.restore().catch(() => {}).finally(() => {
        ready();
        launcher.startWatcher().catch(() => {});
      });
    } catch (error) {
      if (error.code !== 'EADDRINUSE' && !/address already in use/i.test(error.message)) throw error;
      setTimeout(start, 300).unref();
    }
  };
  start();
  return started;
}
