import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { deflateRawSync } from 'node:zlib';
import {
  APPEARANCE_PRESETS,
  applyPresetToAppearance,
  appearanceFromThemeJson,
  DEFAULT_APPEARANCE,
  normalizeAppearance,
} from '../magpie/appearance.mjs';
import { getRuntimeSource } from '../magpie/cdp-client.mjs';
import { readSettings, settingsPathFor } from '../magpie/config.mjs';
import { createControls } from '../magpie/controls.mjs';
import { createPageServiceHandler } from '../magpie/page-service.mjs';
import {
  compileSafeCss,
  detectImageMime,
  validateSafeCss,
  validateThemePackageEntries,
  validateUserCustomCss,
} from '../magpie/safe-css.mjs';
import {
  buildHiddenVbsWrapper,
  buildShortcutInstallScript,
  buildShortcutLauncherScript,
  buildShortcutRemoveScript,
  buildShortcutStatusScript,
  SHORTCUT_NAME,
} from '../magpie/shortcut.mjs';
import { createThemeStore } from '../magpie/themes.mjs';
import { crc32, createZipArchive, extractZipEntries } from '../magpie/zip.mjs';

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function buildOfficialPackageZip({
  id = 'demo.sky.theme',
  name = '晴空主题',
  platforms = ['macos'],
  css = '[data-ds-part="composer"] { border-radius: 16px; background-color: rgba(13, 21, 36, 0.55); }\n[data-ds-part="root"] { color: #f8fafc; }\n',
  image = VALID_PNG,
  tamperSha = false,
  wrapFolder = '',
} = {}) {
  const themeJson = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    id,
    name,
    image: 'background.png',
    appearance: 'dark',
    art: { focusX: 0.72, focusY: 0.35, zoom: 1.25, safeArea: 'left' },
    colors: { background: '#0e131f', panel: '#162032', accent: '#67dce7', text: '#ffffff' },
  }));
  const cssBuf = Buffer.from(css, 'utf8');
  const manifest = {
    packageVersion: 1,
    themeId: id,
    version: '1.0.0',
    skinApiVersion: 1,
    minClientVersion: '1.0.0',
    platforms,
    capabilities: ['background', 'tokens', 'safe-css'],
    publisher: { id: 'demo_author', displayName: 'Demo Author' },
    license: 'MIT',
    provenance: { aiGenerated: false, summary: 'Unit test theme package.' },
    files: [
      { path: 'theme.json', mediaType: 'application/json', bytes: themeJson.length, sha256: sha256(themeJson) },
      { path: 'background.png', mediaType: 'image/png', bytes: image.length, sha256: tamperSha ? '0'.repeat(64) : sha256(image) },
      { path: 'theme.css', mediaType: 'text/css', bytes: cssBuf.length, sha256: sha256(cssBuf) },
    ],
    createdAt: '2026-12-28T00:00:00Z',
  };
  const prefix = wrapFolder ? wrapFolder + '/' : '';
  return createZipArchive([
    [prefix + 'manifest.json', Buffer.from(JSON.stringify(manifest))],
    [prefix + 'theme.json', themeJson],
    [prefix + 'background.png', image],
    [prefix + 'theme.css', cssBuf],
  ]);
}

function makeDeflateZip(name, data) {
  const nameBuf = Buffer.from(name, 'utf8');
  const raw = Buffer.from(data);
  const comp = deflateRawSync(raw);
  const crc = crc32(raw);

  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(0x0800, 6);
  lfh.writeUInt16LE(8, 8); // DEFLATE
  lfh.writeUInt32LE(crc, 14);
  lfh.writeUInt32LE(comp.length, 18);
  lfh.writeUInt32LE(raw.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);

  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(0x0800, 8);
  cdh.writeUInt16LE(8, 10);
  cdh.writeUInt32LE(crc, 16);
  cdh.writeUInt32LE(comp.length, 20);
  cdh.writeUInt32LE(raw.length, 24);
  cdh.writeUInt16LE(nameBuf.length, 28);
  cdh.writeUInt32LE(0, 42);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdh.length + nameBuf.length, 12);
  eocd.writeUInt32LE(lfh.length + nameBuf.length + comp.length, 16);
  return Buffer.concat([lfh, nameBuf, comp, cdh, nameBuf, eocd]);
}

test('M1: marketplace metadata includes MIT license, top-level icon, and searchable zh summary under 300 bytes', async () => {
  const pkgPath = new URL('../package.json', import.meta.url);
  const licensePath = new URL('../LICENSE', import.meta.url);
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  assert.equal(existsSync(licensePath), true);
  assert.equal(pkg.license, 'MIT');
  assert.ok(pkg.files.includes('LICENSE'));
  assert.match(pkg.magpie.icon, /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/);
  assert.ok(pkg.magpie.summary.zh.includes('Codex 工具'));
  assert.ok(Buffer.byteLength(pkg.magpie.summary.zh, 'utf8') <= 300);
  assert.ok(Buffer.byteLength(pkg.magpie.summary.en, 'utf8') <= 300);
  assert.ok(pkg.keywords.includes('magpie-plugin'));
  assert.ok(pkg.keywords.includes('magpie-page'));
});

test('D5: zip extractor handles STORE/DEFLATE, strips single root folder, and rejects unsafe entries', () => {
  const storeZip = buildOfficialPackageZip({ wrapFolder: 'my-theme-root' });
  const extracted = extractZipEntries(storeZip);
  assert.equal(extracted.has('manifest.json'), true);
  assert.equal(extracted.has('background.png'), true);
  assert.equal(extracted.has('theme.json'), true);
  assert.equal(extracted.has('theme.css'), true);

  const defZip = makeDeflateZip('hello.txt', 'hello dreamskin deflate!');
  assert.equal(extractZipEntries(defZip).get('hello.txt').toString('utf8'), 'hello dreamskin deflate!');

  // Zip bomb guard
  assert.throws(() => extractZipEntries(makeDeflateZip('big.txt', 'a'.repeat(5000)), { maxEntryBytes: 100 }), /大小上限/);

  // Traversal rejection
  const evilZip = createZipArchive([['../evil.txt', 'boom']]);
  assert.throws(() => extractZipEntries(evilZip), /路径穿越/);

  // CRC mismatch rejection
  const badCrc = Buffer.from(storeZip);
  badCrc[badCrc.length - 40] ^= 0xff;
  assert.throws(() => extractZipEntries(badCrc));
});

test('D5: Safe CSS validator compiles scoped layer guarding #codex-tools-* and rejects dangerous CSS', () => {
  const css = '[data-ds-part="composer"]:focus-visible { border-radius: 14px; backdrop-filter: blur(12px) saturate(1.1); }\n[data-ds-part="root"] { color: var(--ds-theme-color-text); }';
  const info = validateSafeCss(css);
  assert.equal(info.status, 'validated');
  assert.equal(info.ruleCount, 2);

  const compiled = compileSafeCss(css);
  assert.match(compiled, /@layer dreamskin-community/);
  assert.match(compiled, /html\[data-codex-skin="active"\] \[data-ds-part="composer"\]:not\(\[id\^="codex-tools-"\]\):focus-visible/);
  assert.match(compiled, /html\[data-codex-skin="active"\] body/);

  assert.throws(() => validateSafeCss('@import url(https://evil.test/x.css);'), /@ 规则|禁止/);
  assert.throws(() => validateSafeCss('[data-ds-part="composer"] { /* comment */ color: #fff; }'), /注释/);
  assert.throws(() => validateSafeCss('[data-ds-part="unknown"] { color: #fff; }'), /选择器/);
  assert.throws(() => validateSafeCss('[data-ds-part="composer"] { background-image: url(https://evil.test/a.png); }'), /不允许/);

  assert.equal(validateUserCustomCss('.foo { color: #fff; }').ok, true);
  assert.equal(validateUserCustomCss('@import "https://evil.test/a.css";').ok, false);
  assert.equal(validateUserCustomCss('.x { background: url(https://evil.test/a.png); }').ok, false);
  assert.equal(validateUserCustomCss('.x { width: expression(alert(1)); }').ok, false);
});

test('D5: theme package validator accepts macOS-only official packages, simplified ZIPs, and rejects tampering', () => {
  assert.equal(detectImageMime(VALID_PNG), 'image/png');
  assert.equal(detectImageMime(Buffer.from('not-an-image')), '');

  const ok = validateThemePackageEntries(extractZipEntries(buildOfficialPackageZip({ platforms: ['macos'] })));
  assert.equal(ok.format, 'official');
  assert.equal(ok.id, 'demo.sky.theme');
  assert.equal(ok.imageMime, 'image/png');
  assert.match(ok.safeCssCompiled, /@layer dreamskin-community/);

  assert.throws(
    () => validateThemePackageEntries(extractZipEntries(buildOfficialPackageZip({ tamperSha: true }))),
    /SHA-256/,
  );
  assert.throws(
    () => validateThemePackageEntries(extractZipEntries(buildOfficialPackageZip({ image: Buffer.from('fake-png-bytes') }))),
    /扩展名不匹配/,
  );

  const simpleZip = createZipArchive([
    ['theme.json', JSON.stringify({ schemaVersion: 1, name: '简化本地包', image: 'bg.png' })],
    ['bg.png', VALID_PNG],
  ]);
  const simple = validateThemePackageEntries(extractZipEntries(simpleZip));
  assert.equal(simple.format, 'simple');
  assert.equal(simple.name, '简化本地包');
});

test('D3: appearance presets normalize cleanly and convert theme.json composition values', () => {
  assert.equal(APPEARANCE_PRESETS.length, 7);
  const base = normalizeAppearance({ imageFocusX: 80, imageZoom: 140, safeArea: 'right' });
  const applied = applyPresetToAppearance(base, 'hacker-green');
  assert.equal(applied.accentColor, '#00c800');
  assert.equal(applied.caretColor, '#96ff00');
  assert.equal(applied.surfaceTransparency.composer, 80);
  // Composition preserved across presets
  assert.equal(applied.imageFocusX, 80);
  assert.equal(applied.imageZoom, 140);
  assert.equal(applied.safeArea, 'right');

  const mapped = appearanceFromThemeJson({
    appearance: 'light',
    art: { focusX: 0.72, focusY: 0.25, zoom: 1.5, safeArea: 'left' },
    colors: { background: '#F2EEE5', panel: '#FBF9F3', accent: '#66776F' },
  }, DEFAULT_APPEARANCE);
  assert.equal(mapped.shell, 'light');
  assert.equal(mapped.imageFocusX, 72);
  assert.equal(mapped.imageFocusY, 25);
  assert.equal(mapped.imageZoom, 150);
  assert.equal(mapped.safeArea, 'left');
  assert.equal(mapped.overlayColor, '#f2eee5');
  assert.equal(mapped.composerColor, '#fbf9f3');
  assert.equal(mapped.accentColor, '#66776f');
});

test('D1 & D2: themeStore imports ZIPs, saves current appearance, downloads market themes with SHA-256 verification', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-ds-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const goodZip = buildOfficialPackageZip({ id: 'market.ocean', name: '海风主题' });
  const goodSha = sha256(goodZip);
  let returnCorrupt = false;

  const mockFetch = async url => {
    const u = String(url);
    if (u.includes('/v1/themes?')) {
      return new Response(JSON.stringify({
        total: 1,
        items: [{
          id: 'ver_abc123456789',
          themeId: 'market.ocean',
          name: '海风主题',
          authorDisplayName: 'OceanDev',
          version: '1.0.0',
          license: 'CC BY-NC 4.0',
          downloadCount: 42,
          favoriteCount: 7,
          packageBytes: goodZip.length,
          packageSha256: goodSha,
          displayMeta: { platforms: ['windows'], appearance: 'dark' },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.endsWith('/preview/thumbnail')) {
      return new Response(VALID_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    if (u.endsWith('/v1/themes/ver_abc123456789')) {
      return new Response(JSON.stringify({
        id: 'ver_abc123456789',
        themeId: 'market.ocean',
        name: '海风主题',
        authorDisplayName: 'OceanDev',
        version: '1.0.0',
        license: 'CC BY-NC 4.0',
        packageBytes: goodZip.length,
        packageSha256: goodSha,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.endsWith('/download')) {
      const payload = returnCorrupt ? Buffer.alloc(goodZip.length, 0x41) : goodZip;
      return new Response(payload, { status: 200, headers: { 'content-length': String(payload.length) } });
    }
    return new Response('not found', { status: 404 });
  };

  const store = createThemeStore({ dataDir: dir, fetchImpl: mockFetch });
  const listBefore = await store.listMarket({ sort: 'popular', offset: 0, q: '' });
  assert.equal(listBefore.items.length, 1);
  assert.equal(listBefore.items[0].installedLocalId, '');

  const thumb = await store.fetchMarketThumbnail('ver_abc123456789');
  assert.equal(thumb.mime, 'image/png');

  returnCorrupt = true;
  await assert.rejects(() => store.downloadMarketTheme('ver_abc123456789'), /SHA-256|完整性/);

  returnCorrupt = false;
  const downloaded = await store.downloadMarketTheme('ver_abc123456789');
  assert.equal(downloaded.theme.source, 'market');
  assert.equal(downloaded.theme.name, '海风主题');

  const listAfter = await store.listMarket({ sort: 'popular', offset: 0, q: '' });
  assert.equal(listAfter.items[0].installedLocalId, downloaded.theme.id);

  const runtime = await store.readActiveThemeRuntime(downloaded.theme.id);
  assert.ok(runtime.backgroundDataUrl.startsWith('data:image/png;base64,'));
  assert.match(runtime.safeCssCompiled, /@layer dreamskin-community/);

  const custom = await store.saveCurrentAsTheme({
    name: '我的配置',
    wallpaperDataUrl: 'data:image/png;base64,' + VALID_PNG.toString('base64'),
    appearance: { ...DEFAULT_APPEARANCE, imageZoom: 130 },
  });
  assert.equal(custom.theme.source, 'custom');
  assert.equal((await store.listLocal()).length, 2);

  await store.deleteLocal(custom.theme.id);
  assert.equal((await store.listLocal()).length, 1);
});

test('D6: shortcut builders escape Windows paths safely and reject protected WindowsApps paths', () => {
  const alias = "C:\\Users\\O'Brien 张三\\AppData\\Local\\Microsoft\\WindowsApps\\chatgpt-desktop.exe";
  const ps1 = buildShortcutLauncherScript({
    userDataDir: "C:\\Users\\O'Brien 张三\\profile",
    port: 9229,
    fallbackExe: alias,
  });
  assert.match(ps1, /\$port = 9229/);
  assert.match(ps1, /--remote-debugging-port=\{1\}/);
  assert.match(ps1, /\$parsed\.aliases/);
  const subBlock = ps1.match(/\$raw = & \{([\s\S]*?)\} \| Out-String/)?.[1] || '';
  assert.ok(subBlock.length > 0);
  assert.doesNotMatch(subBlock, /exit 0/);
  assert.match(ps1, /O''Brien 张三/);
  assert.throws(() => buildShortcutLauncherScript({
    userDataDir: 'C:\\profile',
    fallbackExe: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\app\\ChatGPT.exe',
  }), /WindowsApps/);

  const vbs = buildHiddenVbsWrapper('C:\\Users\\a\\launch-codex-cdp.ps1');
  assert.match(vbs, /WScript\.Shell/);
  assert.match(vbs, /launch-codex-cdp\.ps1/);

  const inst = buildShortcutInstallScript({
    target: 'both',
    vbsPath: "C:\\Users\\O'Brien\\launch.vbs",
    workDir: "C:\\Users\\O'Brien",
    shortcutName: SHORTCUT_NAME,
  });
  assert.match(inst, /GetFolderPath\("Programs"\)/);
  assert.match(inst, /GetFolderPath\("Desktop"\)/);
  assert.match(inst, /O''Brien/);
  assert.match(buildShortcutStatusScript(), /startMenu/);
  assert.match(buildShortcutRemoveScript({ target: 'desktop' }), /Remove-Item/);
});

test('CDP runtime tags data-ds-part, applies Safe CSS & scrim, and honors skinPaused without hiding usage bar', async () => {
  const src = await getRuntimeSource();
  function makeEl(tag, { id = '', className = '' } = {}) {
    const attrs = {};
    const node = {
      tagName: tag.toUpperCase(),
      id,
      className,
      children: [],
      parentElement: null,
      textContent: '',
      style: {
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; },
      },
      dataset: {},
      classList: {
        _s: new Set(),
        add(c) { this._s.add(c); },
        remove(c) { this._s.delete(c); },
        toggle(c, on) { if (on) this._s.add(c); else this._s.delete(c); },
        contains(c) { return this._s.has(c); },
      },
      get isConnected() { return true; },
      get firstElementChild() { return this.children[0] || null; },
      get previousElementSibling() {
        if (!this.parentElement) return null;
        const i = this.parentElement.children.indexOf(this);
        return i > 0 ? this.parentElement.children[i - 1] : null;
      },
      get nextElementSibling() {
        if (!this.parentElement) return null;
        const i = this.parentElement.children.indexOf(this);
        return i >= 0 ? (this.parentElement.children[i + 1] || null) : null;
      },
      get nextSibling() { return this.nextElementSibling; },
      appendChild(c) { if (c.parentElement) c.parentElement.removeChild(c); c.parentElement = this; this.children.push(c); return c; },
      append(...ns) { for (const n of ns) this.appendChild(typeof n === 'string' ? { nodeType: 3, textContent: n, parentElement: null, remove() {} } : n); },
      prepend(c) { this.insertBefore(c, this.firstElementChild); },
      insertBefore(c, ref) {
        if (c.parentElement) c.parentElement.removeChild(c);
        c.parentElement = this;
        const i = ref ? this.children.indexOf(ref) : -1;
        if (i >= 0) this.children.splice(i, 0, c);
        else this.children.push(c);
        return c;
      },
      after(c) { this.parentElement?.insertBefore(c, this.nextElementSibling); },
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentElement = null; return c; },
      remove() { this.parentElement?.removeChild(this); },
      replaceChildren(...ns) { for (const c of this.children) c.parentElement = null; this.children = []; this.append(...ns); },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k] ?? null; },
      removeAttribute(k) { delete attrs[k]; },
      addEventListener() {},
      removeEventListener() {},
      contains(n) { let cur = n; while (cur) { if (cur === this) return true; cur = cur.parentElement; } return false; },
      getBoundingClientRect() { return { x: 0, y: 0, width: 700, height: 60, top: 0, left: 0, right: 700, bottom: 60 }; },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        const walk = n => {
          for (const c of (n.children || [])) {
            if (!c.tagName) continue;
            if (sel === '[data-ds-part]' && c.getAttribute('data-ds-part') !== null) out.push(c);
            else if (sel.includes('ComposerLayoutRoot') && String(c.className).includes('ComposerLayoutRoot')) out.push(c);
            else if (sel === 'aside.app-shell-left-panel, aside' && c.tagName === 'ASIDE') out.push(c);
            else if (sel === 'main' && c.tagName === 'MAIN') out.push(c);
            else if (sel === 'header' && c.tagName === 'HEADER') out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
    };
    return node;
  }

  const docEl = makeEl('html');
  const head = makeEl('head');
  const body = makeEl('body');
  const sidebar = makeEl('aside', { className: 'app-shell-left-panel' });
  const main = makeEl('main');
  const header = makeEl('header');
  const card = makeEl('div', { className: 'ComposerLayoutRoot-x' });
  main.append(header, card);
  body.append(sidebar, main);
  docEl.append(head, body);

  const findById = (node, id) => {
    if (node.id === id) return node;
    for (const c of (node.children || [])) {
      if (!c.tagName) continue;
      const hit = findById(c, id);
      if (hit) return hit;
    }
    return null;
  };
  const win = {
    innerWidth: 1200,
    innerHeight: 800,
    matchMedia: () => ({ matches: false }),
    addEventListener() {},
    removeEventListener() {},
  };
  const doc = {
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
    window: win,
    document: doc,
    navigator: {},
    getComputedStyle: () => ({ display: 'block', backgroundColor: 'rgb(16, 18, 24)' }),
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
  });

  win.__codexToolsUpdate({
    widget: { usage: true, cache: true, context: true, metrics: true, hotkey: false },
    enhance: { skinPaused: false, wallpaperEnabled: true, customCss: '.x { opacity: 0.9; }' },
    assets: {
      wallpaperUrl: 'data:image/png;base64,AAAA',
      activeTheme: { id: 't1', name: 'T1', safeCssCompiled: '@layer dreamskin-community { }', colors: { accent: '#67dce7' } },
    },
    stats: { turns: 1, steps: 2, speed: 50, totalTokens: 500, cacheHitPct: 80, contextPct: 12 },
  });

  assert.equal(docEl.getAttribute('data-codex-skin'), 'active');
  assert.equal(sidebar.getAttribute('data-ds-part'), 'sidebar');
  assert.equal(card.getAttribute('data-ds-part'), 'composer');
  assert.ok(findById(docEl, 'codex-tools-wallpaper'));
  assert.ok(findById(docEl, 'codex-tools-wallpaper-scrim'));
  assert.ok(findById(docEl, 'codex-tools-dreamskin-css'));
  assert.ok(findById(docEl, 'codex-tools-usage'));

  win.__codexToolsUpdate({ enhance: { skinPaused: true } });
  assert.equal(docEl.getAttribute('data-codex-skin'), null);
  assert.equal(findById(docEl, 'codex-tools-wallpaper'), null);
  assert.equal(findById(docEl, 'codex-tools-dreamskin-css'), null);
  assert.equal(findById(docEl, 'codex-tools-custom-css'), null);
  assert.ok(findById(docEl, 'codex-tools-usage'));
  win.__codexToolsTeardown();
});

test('page-service serves /api/themes/* and /api/shortcut/* with strict token auth', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-ds-api-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'providers.json'), JSON.stringify({ providers: [] }));
  const file = settingsPathFor(dir);
  const controls = createControls(dir, file);
  const themeStore = createThemeStore({ dataDir: dir });
  const shortcutCalls = [];
  const shortcutOps = {
    status: async () => ({ supported: true, startMenu: { exists: false, path: '' }, desktop: { exists: false, path: '' } }),
    install: async opts => { shortcutCalls.push(opts); return { status: { supported: true, startMenu: { exists: true, path: 'a' }, desktop: { exists: true, path: 'b' } }, message: 'ok' }; },
    remove: async opts => { shortcutCalls.push(opts); return { status: { supported: true, startMenu: { exists: false, path: '' }, desktop: { exists: false, path: '' } }, message: 'removed' }; },
  };
  const token = 'ds-tok';
  const handler = createPageServiceHandler({ controls, pageToken: token, dataDir: dir, themeStore, shortcutOps });
  const call = (p, method = 'GET', body) => handler(new Request('http://127.0.0.1' + p, {
    method,
    headers: { 'x-magpie-codex-tools': token, 'content-type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }));

  // Unauthenticated access rejected everywhere
  assert.equal((await handler(new Request('http://127.0.0.1/api/themes/local'))).status, 403);
  assert.equal((await handler(new Request('http://127.0.0.1/api/themes/local/foo/cover'))).status, 403);
  // Query ?token= must NOT authenticate mutating endpoints
  assert.equal((await handler(new Request(`http://127.0.0.1/api/themes/pause?token=${token}`, { method: 'POST', body: '{"paused":true}' }))).status, 403);

  const zipBuf = buildOfficialPackageZip({ id: 'api.test.theme', name: 'API 测试主题' });
  const imp = await (await call('/api/themes/local/import', 'POST', { base64: zipBuf.toString('base64') })).json();
  assert.equal(imp.theme.name, 'API 测试主题');

  // Cover GET accepts ?token= for <img> rendering under strict CSP
  const coverRes = await handler(new Request(`http://127.0.0.1/api/themes/local/${imp.theme.id}/cover?token=${token}`));
  assert.equal(coverRes.status, 200);
  assert.equal(coverRes.headers.get('content-type'), 'image/png');

  const applied = await (await call('/api/themes/local/apply', 'POST', { id: imp.theme.id })).json();
  assert.equal(applied.config.enhance.activeThemeId, imp.theme.id);
  assert.equal(applied.config.enhance.skinPaused, false);

  const paused = await (await call('/api/themes/pause', 'POST', { paused: true })).json();
  assert.equal(paused.paused, true);
  assert.equal((await readSettings(file)).enhance.skinPaused, true);

  const badCss = await call('/api/enhance', 'PUT', { customCss: '@import url(https://evil.test/a.css);' });
  assert.equal(badCss.status, 400);

  const sc = await (await call('/api/shortcut/install', 'POST', { target: 'desktop' })).json();
  assert.equal(sc.status.desktop.exists, true);
  assert.equal(shortcutCalls[0].target, 'desktop');

  const del = await (await call('/api/themes/local/delete', 'POST', { id: imp.theme.id })).json();
  assert.equal(del.themes.length, 0);
  assert.equal((await readSettings(file)).enhance.activeThemeId, '');
});

test('page/app.js only references DOM IDs present in page/app.html', async () => {
  const html = await readFile(new URL('../page/app.html', import.meta.url), 'utf8');
  const js = await readFile(new URL('../page/app.js', import.meta.url), 'utf8');
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  const missing = [...new Set([...js.matchAll(/\bel\('([^']+)'\)/g)].map(m => m[1]))].filter(id => !htmlIds.has(id));
  assert.deepEqual(missing, []);
});
