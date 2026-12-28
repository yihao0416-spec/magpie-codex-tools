import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { appearanceFromThemeJson, DEFAULT_APPEARANCE, normalizeAppearance } from './appearance.mjs';
import { compileSafeCss, detectImageMime, validateThemePackageEntries } from './safe-css.mjs';
import { extractZipEntries } from './zip.mjs';

const DEFAULT_MARKET_ORIGIN = 'https://api.dreamskin.cc';
const THEME_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VERSION_ID_RE = /^ver_[a-z0-9]{8,64}$/;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_THUMB_BYTES = 4 * 1024 * 1024;
const MAX_LIST_BYTES = 2 * 1024 * 1024;
const MAX_META_BYTES = 64 * 1024;
const MAX_SAVE_IMAGE_BYTES = 10 * 1024 * 1024;
const THUMB_CACHE_MAX = 48;

const MIME_TO_EXT = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['image/svg+xml', '.svg'],
]);
const EXT_TO_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.svg', 'image/svg+xml'],
]);
const DATA_URL_RE = /^data:([a-zA-Z0-9/+.-]+);base64,([A-Za-z0-9+/=\r\n]+)$/;

function httpError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function sanitizeThemeId(raw, fallbackName = 'theme') {
  const base = String(raw || fallbackName)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-._]{2,}/g, '-')
    .slice(0, 52)
    .replace(/[-._]+$/, '');
  if (base && THEME_ID_RE.test(base)) return base;
  return 'theme-' + randomBytes(4).toString('hex');
}

function assertValidThemeId(id) {
  if (typeof id !== 'string' || !THEME_ID_RE.test(id)) {
    throw httpError('无效的本地主题 ID。', 400);
  }
  return id;
}

export function assertMarketVersionId(id) {
  if (typeof id !== 'string' || !VERSION_ID_RE.test(id)) {
    throw httpError('无效的市场主题版本 ID。', 400);
  }
  return id;
}

function ensureInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw httpError('主题路径越界。', 400);
  }
  return path.resolve(target);
}

async function readResponseBytes(response, limit, { verifyLength = false, expectedLength = null } = {}) {
  const headerLen = response.headers?.get?.('content-length');
  if (headerLen !== null && headerLen !== undefined) {
    const parsed = Number(headerLen);
    if (verifyLength && expectedLength !== null && parsed !== expectedLength) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error('下载长度与市场元数据不一致。');
    }
    if (Number.isFinite(parsed) && parsed > limit) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error('响应内容超出大小上限。');
    }
  }
  if (!response.body) {
    const arr = Buffer.from(await response.arrayBuffer());
    if (arr.length > limit) throw new Error('响应内容超出大小上限。');
    return arr;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limit) throw new Error('响应内容超出大小上限。');
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

export function createThemeStore({
  dataDir,
  fetchImpl = fetch,
  marketOrigin = DEFAULT_MARKET_ORIGIN,
} = {}) {
  if (!dataDir || typeof dataDir !== 'string') {
    throw new Error('createThemeStore 需要有效的 dataDir。');
  }
  const themesRoot = path.join(dataDir, 'codex-themes');
  const runtimeCache = new Map(); // id -> { mtimeMs, data }
  const thumbCache = new Map(); // versionId -> { data, mime }
  const activeDownloads = new Map(); // versionId -> Promise

  function themeDirFor(id) {
    assertValidThemeId(id);
    return ensureInside(themesRoot, path.join(themesRoot, id));
  }

  async function readMetaFile(dir) {
    const metaPath = path.join(dir, 'meta.json');
    try {
      const raw = JSON.parse(await readFile(metaPath, 'utf8'));
      if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !THEME_ID_RE.test(raw.id)) {
        return null;
      }
      return raw;
    } catch {
      return null;
    }
  }

  function toPublicMeta(meta) {
    return {
      id: meta.id,
      name: meta.name || meta.id,
      author: meta.author || '',
      version: meta.version || '1.0.0',
      license: meta.license || '',
      source: meta.source || 'local',
      marketThemeId: meta.marketThemeId || '',
      marketVersionId: meta.marketVersionId || '',
      hasSafeCss: Boolean(meta.hasSafeCss),
      appearance: normalizeAppearance(meta.appearance),
      colors: meta.colors && typeof meta.colors === 'object' ? meta.colors : {},
      tags: Array.isArray(meta.tags) ? meta.tags.slice(0, 8) : [],
      createdAt: Number(meta.createdAt) || 0,
      updatedAt: Number(meta.updatedAt) || 0,
      coverPath: `api/themes/local/${encodeURIComponent(meta.id)}/cover`,
    };
  }

  async function listLocal() {
    let entries;
    try { entries = await readdir(themesRoot, { withFileTypes: true }); }
    catch { return []; }
    const items = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || !THEME_ID_RE.test(entry.name)) continue;
      const meta = await readMetaFile(path.join(themesRoot, entry.name));
      if (!meta) continue;
      items.push(toPublicMeta(meta));
    }
    items.sort((a, b) => (b.updatedAt - a.updatedAt) || a.name.localeCompare(b.name, 'zh-CN'));
    return items;
  }

  async function getLocal(id) {
    const dir = themeDirFor(id);
    const meta = await readMetaFile(dir);
    return meta ? toPublicMeta(meta) : null;
  }

  async function findImageFile(dir, meta) {
    if (meta?.imageFile && !path.basename(meta.imageFile).includes('..') && path.basename(meta.imageFile) === meta.imageFile) {
      const candidate = path.join(dir, meta.imageFile);
      if (existsSync(candidate)) {
        const mime = EXT_TO_MIME.get(path.extname(meta.imageFile).toLowerCase()) || '';
        if (mime) return { file: candidate, mime };
      }
    }
    for (const [ext, mime] of EXT_TO_MIME) {
      const candidate = path.join(dir, 'background' + ext);
      if (existsSync(candidate)) return { file: candidate, mime };
    }
    return null;
  }

  async function readLocalCover(id) {
    const dir = themeDirFor(id);
    const meta = await readMetaFile(dir);
    if (!meta) throw httpError('未找到该本地主题。', 404);
    const img = await findImageFile(dir, meta);
    if (!img) throw httpError('该主题缺少背景图片。', 404);
    return { data: await readFile(img.file), mime: img.mime };
  }

  async function readActiveThemeRuntime(id) {
    if (!id || !THEME_ID_RE.test(id)) return null;
    const dir = ensureInside(themesRoot, path.join(themesRoot, id));
    const metaPath = path.join(dir, 'meta.json');
    let info;
    try { info = await stat(metaPath); }
    catch {
      runtimeCache.delete(id);
      return null;
    }
    const cached = runtimeCache.get(id);
    if (cached && cached.mtimeMs === info.mtimeMs) return cached.data;

    const meta = await readMetaFile(dir);
    if (!meta) return null;
    const img = await findImageFile(dir, meta);
    let backgroundDataUrl = '';
    if (img) {
      const buf = await readFile(img.file);
      backgroundDataUrl = `data:${img.mime};base64,${buf.toString('base64')}`;
    }
    let safeCssCompiled = '';
    const cssPath = path.join(dir, 'theme.css');
    if (meta.hasSafeCss && existsSync(cssPath)) {
      try {
        const rawCss = await readFile(cssPath, 'utf8');
        safeCssCompiled = compileSafeCss(rawCss);
      } catch {
        safeCssCompiled = '';
      }
    }
    const runtime = {
      id: meta.id,
      name: meta.name || meta.id,
      backgroundDataUrl,
      safeCssCompiled,
      colors: meta.colors && typeof meta.colors === 'object' ? meta.colors : {},
      appearance: normalizeAppearance(meta.appearance),
    };
    runtimeCache.set(id, { mtimeMs: info.mtimeMs, data: runtime });
    return runtime;
  }

  async function writeThemeAtomically(id, filesMap, meta) {
    await mkdir(themesRoot, { recursive: true });
    const targetDir = themeDirFor(id);
    const tmpDir = ensureInside(themesRoot, path.join(themesRoot, `.tmp-${randomUUID()}`));
    const backupDir = ensureInside(themesRoot, path.join(themesRoot, `.bak-${randomUUID()}`));
    let backedUp = false;
    try {
      await mkdir(tmpDir, { recursive: true });
      for (const [name, content] of filesMap) {
        await writeFile(path.join(tmpDir, name), content);
      }
      await writeFile(path.join(tmpDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
      if (existsSync(targetDir)) {
        await rename(targetDir, backupDir);
        backedUp = true;
      }
      await rename(tmpDir, targetDir);
      if (backedUp) await rm(backupDir, { recursive: true, force: true }).catch(() => {});
    } catch (err) {
      if (backedUp && !existsSync(targetDir) && existsSync(backupDir)) {
        await rename(backupDir, targetDir).catch(() => {});
      }
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
    runtimeCache.delete(id);
  }

  async function resolveImportId(pkg, marketMeta) {
    const rawCandidate = marketMeta?.themeId || pkg.id || pkg.name;
    const base = sanitizeThemeId(rawCandidate, 'theme');
    if (marketMeta?.id) {
      const existing = await listLocal();
      const sameMarket = existing.find(item =>
        item.marketVersionId === marketMeta.id ||
        (marketMeta.themeId && item.marketThemeId === marketMeta.themeId),
      );
      if (sameMarket) return sameMarket.id;
    }
    const candidateDir = path.join(themesRoot, base);
    if (!existsSync(candidateDir)) return base;
    if (pkg.id) {
      const prev = await readMetaFile(candidateDir);
      if (prev && prev.source !== 'market' && prev.marketThemeId === '') return base;
    }
    return sanitizeThemeId(`${base.slice(0, 40)}-${randomBytes(3).toString('hex')}`);
  }

  async function importZipBuffer(buffer, { marketMeta = null } = {}) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (!buf.length || buf.length > MAX_ARCHIVE_BYTES) {
      throw httpError('主题 ZIP 大小必须在 1 字节到 32 MB 之间。', 400);
    }
    const entries = extractZipEntries(buf);
    const pkg = validateThemePackageEntries(entries);
    const id = await resolveImportId(pkg, marketMeta);
    const ext = MIME_TO_EXT.get(pkg.imageMime) || '.png';
    const imageFile = 'background' + ext;
    const now = Date.now();
    const appearance = appearanceFromThemeJson(pkg.themeJson, DEFAULT_APPEARANCE);

    const filesMap = new Map();
    filesMap.set(imageFile, pkg.imageBytes);
    filesMap.set('theme.json', JSON.stringify(pkg.themeJson, null, 2) + '\n');
    if (pkg.safeCssRaw) filesMap.set('theme.css', pkg.safeCssRaw);

    const meta = {
      id,
      name: (marketMeta?.name || pkg.name || id).slice(0, 80),
      author: (marketMeta?.authorDisplayName || pkg.author || '').slice(0, 80),
      version: (marketMeta?.version || pkg.version || '1.0.0').slice(0, 32),
      license: (marketMeta?.license || pkg.license || '').slice(0, 64),
      source: marketMeta ? 'market' : 'import',
      marketThemeId: marketMeta?.themeId || (pkg.format === 'official' ? pkg.id : ''),
      marketVersionId: marketMeta?.id || '',
      imageFile,
      hasSafeCss: Boolean(pkg.safeCssRaw),
      appearance,
      colors: pkg.themeJson.colors || {},
      tags: Array.isArray(marketMeta?.tags) ? marketMeta.tags.filter(t => typeof t === 'string').slice(0, 8) : [],
      createdAt: now,
      updatedAt: now,
    };

    await writeThemeAtomically(id, filesMap, meta);
    const themes = await listLocal();
    return { theme: toPublicMeta(meta), themes };
  }

  async function saveCurrentAsTheme({
    name,
    author = '本地自定义',
    wallpaperDataUrl = '',
    appearance = DEFAULT_APPEARANCE,
    colors = {},
  } = {}) {
    const cleanName = typeof name === 'string' ? name.trim().slice(0, 80) : '';
    if (!cleanName) throw httpError('请输入主题名称。', 400);
    if (typeof wallpaperDataUrl !== 'string' || !wallpaperDataUrl.trim()) {
      throw httpError('请先上传壁纸或应用一个带背景图的主题，再另存为本地主题。', 400);
    }
    const match = DATA_URL_RE.exec(wallpaperDataUrl.trim());
    if (!match) throw httpError('当前背景图数据无效。', 400);
    const declaredMime = match[1].toLowerCase();
    const ext = MIME_TO_EXT.get(declaredMime);
    if (!ext) throw httpError(`不支持的背景图格式：${declaredMime}`, 400);
    const imgBytes = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    if (!imgBytes.length || imgBytes.length > MAX_SAVE_IMAGE_BYTES) {
      throw httpError('背景图大小不能超过 10 MB。', 400);
    }
    if (declaredMime === 'image/png' || declaredMime === 'image/jpeg' || declaredMime === 'image/webp') {
      const detected = detectImageMime(imgBytes);
      if (detected !== declaredMime) {
        throw httpError('背景图文件内容与声明的格式不匹配。', 400);
      }
    }

    const normApp = normalizeAppearance(appearance);
    const slug = sanitizeThemeId(cleanName, 'custom');
    const id = sanitizeThemeId(`custom-${slug.slice(0, 32)}-${randomBytes(3).toString('hex')}`);
    const imageFile = 'background' + ext;
    const now = Date.now();
    const themeJson = {
      schemaVersion: 1,
      id,
      name: cleanName,
      image: imageFile,
      appearance: normApp.shell,
      art: {
        focusX: normApp.imageFocusX / 100,
        focusY: normApp.imageFocusY / 100,
        zoom: normApp.imageZoom / 100,
        safeArea: normApp.safeArea,
      },
      ...(colors && typeof colors === 'object' && Object.keys(colors).length ? { colors } : {}),
    };
    const meta = {
      id,
      name: cleanName,
      author: String(author || '本地自定义').trim().slice(0, 80),
      version: '1.0.0',
      license: 'Local',
      source: 'custom',
      marketThemeId: '',
      marketVersionId: '',
      imageFile,
      hasSafeCss: false,
      appearance: normApp,
      colors: colors && typeof colors === 'object' ? colors : {},
      tags: ['自定义'],
      createdAt: now,
      updatedAt: now,
    };

    const filesMap = new Map([
      [imageFile, imgBytes],
      ['theme.json', JSON.stringify(themeJson, null, 2) + '\n'],
    ]);
    await writeThemeAtomically(id, filesMap, meta);
    const themes = await listLocal();
    return { theme: toPublicMeta(meta), themes };
  }

  async function deleteLocal(id) {
    const dir = themeDirFor(id);
    runtimeCache.delete(id);
    await rm(dir, { recursive: true, force: true });
    return { themes: await listLocal() };
  }

  /* ---------- DreamSkin community market client ---------- */
  async function marketRequest(urlPath, timeoutMs = 25_000) {
    const response = await fetchImpl(marketOrigin + urlPath, {
      redirect: 'error',
      headers: { 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw httpError(`DreamSkin 市场请求失败（HTTP ${response.status}）。`, 502);
    }
    return response;
  }

  async function marketJson(urlPath, limit) {
    const buf = await readResponseBytes(await marketRequest(urlPath), limit);
    try { return JSON.parse(buf.toString('utf8')); }
    catch { throw httpError('DreamSkin 市场返回了无效 JSON。', 502); }
  }

  async function listMarket({ sort = 'popular', offset = 0, q = '' } = {}) {
    const cleanSort = ['recent', 'popular', 'favorites'].includes(sort) ? sort : 'popular';
    const cleanOffset = Number(offset);
    const cleanQ = typeof q === 'string' ? q.trim() : '';
    if (!Number.isSafeInteger(cleanOffset) || cleanOffset < 0 || cleanQ.length > 200) {
      throw httpError('市场查询参数无效。', 400);
    }
    const qs = new URLSearchParams({
      sort: cleanSort,
      offset: String(cleanOffset),
      limit: '18',
      ...(cleanQ ? { q: cleanQ } : {}),
    });
    const data = await marketJson(`/v1/themes?${qs}`, MAX_LIST_BYTES);
    if (!Array.isArray(data?.items) || !Number.isFinite(Number(data?.total))) {
      throw httpError('DreamSkin 市场返回了无效的主题列表。', 502);
    }
    const localThemes = await listLocal();
    const byVersion = new Map();
    const byThemeId = new Map();
    for (const lt of localThemes) {
      if (lt.marketVersionId) byVersion.set(lt.marketVersionId, lt.id);
      if (lt.marketThemeId) byThemeId.set(lt.marketThemeId, lt.id);
    }
    const items = data.items.map(item => ({
      id: item.id,
      themeId: item.themeId || '',
      name: item.name || item.slug || item.id,
      authorDisplayName: item.authorDisplayName || '匿名作者',
      version: item.version || '',
      license: item.license || '',
      downloadCount: Number(item.downloadCount) || 0,
      favoriteCount: Number(item.favoriteCount) || 0,
      featured: Boolean(item.featured),
      tags: Array.isArray(item.tags) ? item.tags.slice(0, 6) : [],
      platforms: Array.isArray(item.displayMeta?.platforms) ? item.displayMeta.platforms : [],
      appearance: item.displayMeta?.appearance || 'auto',
      packageBytes: Number(item.packageBytes) || 0,
      installedLocalId: byVersion.get(item.id) || (item.themeId ? byThemeId.get(item.themeId) : '') || '',
    }));
    return {
      items,
      total: Number(data.total),
      limit: 18,
      offset: cleanOffset,
      sort: cleanSort,
    };
  }

  async function fetchMarketThumbnail(id) {
    assertMarketVersionId(id);
    const cached = thumbCache.get(id);
    if (cached) {
      thumbCache.delete(id);
      thumbCache.set(id, cached);
      return cached;
    }
    const response = await marketRequest(`/v1/themes/${id}/preview/thumbnail`, 20_000);
    const mime = String(response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/avif'].includes(mime)) {
      await response.body?.cancel?.().catch(() => {});
      throw httpError('市场缩略图格式无效。', 502);
    }
    const data = await readResponseBytes(response, MAX_THUMB_BYTES);
    const entry = { data, mime };
    thumbCache.set(id, entry);
    if (thumbCache.size > THUMB_CACHE_MAX) {
      const oldest = thumbCache.keys().next().value;
      thumbCache.delete(oldest);
    }
    return entry;
  }

  async function downloadMarketTheme(id) {
    assertMarketVersionId(id);
    if (activeDownloads.has(id)) return activeDownloads.get(id);
    const job = (async () => {
      const metadata = await marketJson(`/v1/themes/${id}`, MAX_META_BYTES);
      if (
        metadata?.id !== id ||
        !Number.isSafeInteger(metadata?.packageBytes) ||
        metadata.packageBytes < 1 ||
        metadata.packageBytes > MAX_ARCHIVE_BYTES ||
        !/^[a-f0-9]{64}$/.test(String(metadata?.packageSha256 || ''))
      ) {
        throw httpError('市场主题元数据缺少有效的大小或 SHA-256 校验信息。', 502);
      }
      const response = await marketRequest(`/v1/themes/${id}/download`, 60_000);
      const declared = response.headers?.get?.('content-length');
      if (declared !== null && declared !== undefined && Number(declared) !== metadata.packageBytes) {
        await response.body?.cancel?.().catch(() => {});
        throw new Error('下载文件长度与市场元数据不一致。');
      }

      const hash = createHash('sha256');
      const chunks = [];
      let received = 0;
      if (response.body) {
        for await (const chunk of response.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          received += buf.length;
          if (received > metadata.packageBytes) {
            throw new Error('主题下载大小超过声明上限。');
          }
          hash.update(buf);
          chunks.push(buf);
        }
      } else {
        const buf = Buffer.from(await response.arrayBuffer());
        received = buf.length;
        if (received > metadata.packageBytes) {
          throw new Error('主题下载大小超过声明上限。');
        }
        hash.update(buf);
        chunks.push(buf);
      }

      const digest = hash.digest('hex');
      if (received !== metadata.packageBytes || digest !== metadata.packageSha256) {
        throw new Error('主题包完整性校验（SHA-256 / 字节数）失败，已放弃导入。');
      }
      const zipBuf = Buffer.concat(chunks, received);
      const imported = await importZipBuffer(zipBuf, { marketMeta: metadata });
      return {
        ...imported,
        versionId: id,
        message: `已下载并校验导入「${imported.theme.name}」`,
      };
    })();
    activeDownloads.set(id, job);
    try { return await job; }
    finally { activeDownloads.delete(id); }
  }

  return {
    themesRoot,
    listLocal,
    getLocal,
    readLocalCover,
    readActiveThemeRuntime,
    importZipBuffer,
    saveCurrentAsTheme,
    deleteLocal,
    listMarket,
    fetchMarketThumbnail,
    downloadMarketTheme,
  };
}
