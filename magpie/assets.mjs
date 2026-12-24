import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const VALID_KINDS = new Set(['wallpaper', 'splash']);
const MAX_ASSET_BYTES = 10 * 1024 * 1024;
const MIME_TO_EXT = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
  ['image/svg+xml', 'svg'],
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

const assetCache = new Map(); // `${dir}:${kind}` -> { file, mtimeMs, dataUrl }

function assetsDirFor(dataDir) {
  return path.join(dataDir, 'codex-assets');
}

function assertKind(kind) {
  if (!VALID_KINDS.has(kind)) throw new Error('不支持的图片类型。');
}

async function findAssetFile(dataDir, kind) {
  const dir = assetsDirFor(dataDir);
  let names;
  try { names = await readdir(dir); }
  catch { return null; }
  for (const name of names) {
    const ext = path.extname(name).toLowerCase();
    if (!EXT_TO_MIME.has(ext)) continue;
    if (name === kind + ext) return path.join(dir, name);
  }
  return null;
}

export async function clearAsset(dataDir, kind) {
  assertKind(kind);
  const dir = assetsDirFor(dataDir);
  let names = [];
  try { names = await readdir(dir); }
  catch { return false; }
  let removed = false;
  for (const name of names) {
    if (name.startsWith(kind + '.')) {
      await rm(path.join(dir, name), { force: true }).catch(() => {});
      removed = true;
    }
  }
  assetCache.delete(`${dir}:${kind}`);
  return removed;
}

export async function saveAsset(dataDir, kind, dataUrl) {
  assertKind(kind);
  if (typeof dataUrl !== 'string') throw new Error('图片数据无效。');
  const match = DATA_URL_RE.exec(dataUrl.trim());
  if (!match) throw new Error('仅支持 PNG、JPEG、WebP、GIF 或 SVG 图片。');
  const mime = match[1].toLowerCase();
  const ext = MIME_TO_EXT.get(mime);
  if (!ext) throw new Error('不支持的图片格式：' + mime);
  const bytes = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (!bytes.length) throw new Error('图片内容为空。');
  if (bytes.length > MAX_ASSET_BYTES) throw new Error('图片大小不能超过 10 MB。');

  const dir = assetsDirFor(dataDir);
  await mkdir(dir, { recursive: true });
  await clearAsset(dataDir, kind);

  const target = path.join(dir, `${kind}.${ext}`);
  const tmp = target + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, bytes);
    await rename(tmp, target);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  assetCache.delete(`${dir}:${kind}`);
  return { kind, mime, bytes: bytes.length, file: target };
}

export async function readAssetDataUrl(dataDir, kind) {
  assertKind(kind);
  const dir = assetsDirFor(dataDir);
  const cacheKey = `${dir}:${kind}`;
  const file = await findAssetFile(dataDir, kind);
  if (!file) {
    assetCache.delete(cacheKey);
    return '';
  }
  let info;
  try { info = await stat(file); }
  catch {
    assetCache.delete(cacheKey);
    return '';
  }
  const cached = assetCache.get(cacheKey);
  if (cached && cached.file === file && cached.mtimeMs === info.mtimeMs) {
    return cached.dataUrl;
  }
  const ext = path.extname(file).toLowerCase();
  const mime = EXT_TO_MIME.get(ext);
  if (!mime) return '';
  const bytes = await readFile(file);
  const dataUrl = `data:${mime};base64,${bytes.toString('base64')}`;
  assetCache.set(cacheKey, { file, mtimeMs: info.mtimeMs, dataUrl });
  return dataUrl;
}

export async function getAssetFlags(dataDir) {
  const [wallpaper, splash] = await Promise.all([
    findAssetFile(dataDir, 'wallpaper'),
    findAssetFile(dataDir, 'splash'),
  ]);
  return {
    hasWallpaper: Boolean(wallpaper),
    hasSplash: Boolean(splash),
  };
}
