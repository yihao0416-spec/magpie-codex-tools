import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isPresetId, normalizeAppearance } from './appearance.mjs';

export const VALID_PROVIDER_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

export const PROVIDERS = [
  { id: 'codex666-zstd', name: 'codex666' },
  { id: 'cccccc-zstd', name: 'cccccc' },
  { id: 'naapi-zstd', name: 'naapi' },
];

export function settingsPathFor(directory) {
  const root = typeof directory === 'string' && directory.trim() ? directory : process.cwd();
  return path.join(root, 'plugin-data', 'magpie-codex-tools.json');
}

export function normalizeResponsesBase(value) {
  let url;
  try {
    url = new URL(String(value ?? '').trim());
  } catch {
    throw new Error('请输入有效的上游地址，例如 https://relay.example.com/v1。');
  }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('上游地址必须使用 HTTPS，回环地址可使用 HTTP，且不能包含账号、查询参数或片段。');
  }
  let pathname = url.pathname.replace(/\/+$/, '').replace(/\/responses$/, '');
  if (!pathname || pathname === '/api') pathname += '/v1';
  url.pathname = pathname;
  return url.href;
}

export function parseModelIDs(value) {
  const text = String(value ?? '').trim();
  if (!text || text.toLowerCase() === 'auto') return [];
  const ids = [...new Set(text.split(',').map((model) => model.trim()).filter(Boolean))];
  if (ids.length > 100 || ids.some((id) => id.length > 160)) {
    throw new Error('最多填写 100 个模型 ID，每个 ID 不得超过 160 个字符。');
  }
  return ids;
}

function normalizeProviderSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const baseURL = typeof value.baseURL === 'string' ? value.baseURL : '';
  const modelIDs = Array.isArray(value.modelIDs)
    ? value.modelIDs.filter((id) => typeof id === 'string').slice(0, 100)
    : [];
  return {
    baseURL,
    modelIDs,
    zstdEnabled: value.zstdEnabled === true,
    keyConfigured: value.keyConfigured === true,
  };
}

export const VALID_THEMES = ['default', 'oled', 'warm', 'soft-light', 'high-contrast'];
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const THEME_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function cleanThemeId(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return THEME_ID_RE.test(s) ? s : '';
}

function clampNum(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function clampInt(value, min, max, fallback) {
  return Math.round(clampNum(value, min, max, fallback));
}

function cleanStr(value, maxLen) {
  return typeof value === 'string' ? value.trim().slice(0, maxLen) : '';
}

function normalizeEnhance(value) {
  const src = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const theme = VALID_THEMES.includes(src.theme) ? src.theme : 'default';
  const accent = typeof src.accent === 'string' && HEX_COLOR_RE.test(src.accent.trim()) ? src.accent.trim() : '';
  const customCss = typeof src.customCss === 'string' ? src.customCss.slice(0, 8192) : '';
  return {
    autoInject: src.autoInject !== false,
    requestStatus: src.requestStatus !== false,
    topOverview: src.topOverview !== false,
    theme,
    accent,
    customCss,
    wallpaperEnabled: src.wallpaperEnabled === true,
    wallpaperOpacity: clampNum(src.wallpaperOpacity, 0.05, 0.85, 0.26),
    wallpaperBlur: clampNum(src.wallpaperBlur, 0, 24, 4),
    welcomeEnabled: src.welcomeEnabled === true,
    welcomeTitle: cleanStr(src.welcomeTitle, 80),
    welcomeSubtitle: cleanStr(src.welcomeSubtitle, 160),
    splashEnabled: src.splashEnabled === true,
    splashDurationMs: clampInt(src.splashDurationMs, 400, 4000, 1200),
    skinPaused: src.skinPaused === true,
    activeThemeId: cleanThemeId(src.activeThemeId),
    appearancePreset: isPresetId(src.appearancePreset) ? src.appearancePreset : '',
    appearance: normalizeAppearance(src.appearance),
  };
}

function normalizeSettings(value) {
  const providers = {};
  if (value?.providers && typeof value.providers === 'object' && !Array.isArray(value.providers)) {
    for (const provider of PROVIDERS) {
      const settings = normalizeProviderSettings(value.providers[provider.id]);
      if (settings) providers[provider.id] = settings;
    }
  }
  let compressionProviders;
  let compression;
  if (Array.isArray(value?.compressionProviders)) {
    compressionProviders = [...new Set(value.compressionProviders.filter(
      id => typeof id === 'string' && VALID_PROVIDER_ID.test(id),
    ))];
    compression = compressionProviders.length > 0;
  } else if (value?.compression === true) {
    // Legacy sentinel: migrate from attached/legacy routes on first load.
    compressionProviders = null;
    compression = true;
  } else {
    compressionProviders = [];
    compression = false;
  }
  return {
    providers,
    compression,
    compressionProviders,
    usage: value?.usage === true,
    cache: value?.cache !== false,
    context: value?.context !== false,
    metrics: value?.metrics !== false,
    hotkey: value?.hotkey !== false,
    enhance: normalizeEnhance(value?.enhance),
  };
}

export function readSettingsSync(filePath) {
  try {
    return normalizeSettings(JSON.parse(readFileSync(filePath, 'utf8')));
  } catch {
    return normalizeSettings({});
  }
}

export async function readSettings(filePath) {
  try {
    return normalizeSettings(JSON.parse(await readFile(filePath, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('无法读取 Codex 工具设置，请检查配置文件。');
    return normalizeSettings({});
  }
}

export async function writeSettings(filePath, settings) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = filePath + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporaryPath, JSON.stringify(normalizeSettings(settings), null, 2) + '\n', { mode: 0o600 });
    await rename(temporaryPath, filePath);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}
