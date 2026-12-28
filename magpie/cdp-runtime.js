(() => {
  if (typeof window.__codexToolsTeardown === 'function') window.__codexToolsTeardown();
  window.__codexToolsInstalled = true;

  const THEMES = {
    default: '',
    oled: `
      :root, body, [class*="app-shell"], main { background-color: #09090b !important; }
      aside, nav, [class*="left-panel"], [class*="sidebar-foreground"] { background-color: #0e0e12 !important; }
      .ProseMirror { caret-color: var(--ct-accent, #8fa3ff) !important; }
    `,
    warm: `
      :root, body, [class*="app-shell"], main { background-color: #1c1917 !important; color: #f5f5f4 !important; }
      aside, nav, [class*="left-panel"], [class*="sidebar-foreground"] { background-color: #231f1c !important; }
      [class*="bg-composer"], [class*="rounded-"] > .ProseMirror { background-color: #292524 !important; }
    `,
    'soft-light': `
      :root, body, [class*="app-shell"], main { background-color: #f7f6f2 !important; color: #27272a !important; }
      aside, nav, [class*="left-panel"], [class*="sidebar-foreground"] { background-color: #efede7 !important; }
    `,
    'high-contrast': `
      :root, body, [class*="app-shell"], main { background-color: #000000 !important; color: #ffffff !important; }
      button, input, textarea { border-color: rgba(255,255,255,0.28) !important; }
    `,
  };

  const STATUS_COLORS = {
    requesting: '#f59e0b',
    streaming: '#22c55e',
    thinking: '#60a5fa',
    tool: '#38bdf8',
    done: '#22c55e',
  };

  const SVG_NS = 'http://www.w3.org/2000/svg';

  let state = {
    widget: {
      usage: true,
      cache: true,
      context: true,
      metrics: true,
      hotkey: true,
    },
    enhance: {
      requestStatus: true,
      topOverview: true,
      theme: 'default',
      accent: '',
      customCss: '',
      wallpaperEnabled: false,
      wallpaperOpacity: 0.26,
      wallpaperBlur: 4,
      welcomeEnabled: false,
      welcomeTitle: '',
      welcomeSubtitle: '',
      splashEnabled: false,
      splashDurationMs: 1200,
      skinPaused: false,
      activeThemeId: '',
      appearancePreset: '',
      appearance: null,
    },
    assets: {
      wallpaperUrl: '',
      splashUrl: '',
      activeTheme: null,
    },
    activity: null,
    stats: null,
    overview: null,
  };

  let observer;
  let timer;
  let activityTick;
  let toastTimer;
  let splashTimer;
  let openPopover = null; // 'stats' | 'tokens' | 'context' | null
  let overviewOpen = false;
  let overviewLoading = false;
  let lastReportedTitle = null;
  let lastReportedRunning = null;
  let cachedBaseDark = null;

  function sendHost(payload) {
    try {
      if (typeof window.__codexToolsHost === 'function') {
        window.__codexToolsHost(JSON.stringify(payload));
      }
    } catch {}
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function isCodexToolsNode(node) {
    let cur = node && node.nodeType === 1 ? node : node?.parentElement;
    for (let i = 0; i < 6 && cur; i++, cur = cur.parentElement) {
      if (typeof cur.id === 'string' && cur.id.startsWith('codex-tools-')) return true;
    }
    return false;
  }

  function getTitle() {
    const els = document.querySelectorAll('[class*="text-conversation-title"]');
    for (const el of els) {
      if (!isElementVisible(el)) continue;
      const text = (el.textContent || '').trim();
      if (text) return text;
    }
    return '';
  }

  function getComposer() {
    const els = document.querySelectorAll('.ProseMirror[contenteditable="true"], [contenteditable="true"].ProseMirror');
    for (const el of els) {
      if (isElementVisible(el)) return el;
    }
    return els[0] || null;
  }

  function getComposerCard() {
    const cards = document.querySelectorAll('[class*="ComposerLayoutRoot"], [class*="ComposerSurface"]');
    for (const card of cards) {
      if (isElementVisible(card)) return card;
    }
    const editor = getComposer();
    if (!editor) return null;
    let rounded = null;
    let cur = editor.parentElement;
    for (let i = 0; i < 10 && cur; i++, cur = cur.parentElement) {
      if (!isElementVisible(cur)) continue;
      try {
        const cs = getComputedStyle(cur);
        const radius = parseFloat(cs.borderTopLeftRadius) || 0;
        const bg = cs.backgroundColor || '';
        const opaque = bg && bg !== 'transparent' && !/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0\s*\)$/.test(bg);
        if (radius >= 12 && opaque) rounded = cur;
      } catch {}
    }
    return rounded || editor.closest('form') || editor.parentElement;
  }

  function getComposerDock(card) {
    if (!card || !card.parentElement) return null;
    const cardRect = card.getBoundingClientRect();
    if (!cardRect || cardRect.width <= 0) return null;
    let best = null;
    let child = card;
    let cur = card.parentElement;
    for (let i = 0; i < 6 && cur && cur !== document.body && cur !== document.documentElement; i++) {
      let display = '';
      try { display = getComputedStyle(cur).display; } catch {}
      if (display !== 'contents') {
        const r = cur.getBoundingClientRect();
        if (Math.abs(r.width - cardRect.width) <= 4) {
          let prev = child.previousElementSibling;
          while (prev) {
            if (!(typeof prev.id === 'string' && prev.id.startsWith('codex-tools-'))) {
              best = cur;
              break;
            }
            prev = prev.previousElementSibling;
          }
        }
      }
      child = cur;
      cur = cur.parentElement;
    }
    return best;
  }

  function isDarkTheme() {
    const e = state.enhance || {};
    if (!e.skinPaused) {
      const shell = e.appearance?.shell;
      if (shell === 'light') return false;
      if (shell === 'dark') return true;
      const theme = e.theme;
      if (theme === 'soft-light') return false;
      if (theme === 'oled' || theme === 'warm' || theme === 'high-contrast') return true;
    }
    try {
      if (!document.getElementById('codex-tools-wallpaper')) {
        const probe = document.querySelector('main') || document.body;
        const bg = getComputedStyle(probe).backgroundColor || '';
        const oklab = /oklab\(\s*([0-9.]+)/.exec(bg);
        if (oklab) {
          cachedBaseDark = parseFloat(oklab[1]) < 0.6;
          return cachedBaseDark;
        }
        const rgb = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(bg);
        if (rgb && bg !== 'rgba(0, 0, 0, 0)') {
          const lum = 0.2126 * Number(rgb[1]) + 0.7152 * Number(rgb[2]) + 0.0722 * Number(rgb[3]);
          cachedBaseDark = lum < 140;
          return cachedBaseDark;
        }
      }
    } catch {}
    if (cachedBaseDark !== null) return cachedBaseDark;
    return window.matchMedia?.('(prefers-color-scheme: light)').matches !== true;
  }

  function hexToRgbTriplet(hex, fallback = '13 21 36') {
    const s = String(hex || '').trim();
    const m = /^#([0-9a-fA-F]{6})$/.exec(s);
    if (!m) return fallback;
    const n = parseInt(m[1], 16);
    return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`;
  }

  function transparencyToAlpha(val, fallback = 45) {
    const n = Number(val);
    const pct = Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : fallback;
    return (1 - pct / 100).toFixed(3);
  }

  function setDsPart(node, part) {
    if (!node || typeof node.setAttribute !== 'function' || isCodexToolsNode(node)) return;
    if (node.getAttribute('data-ds-part') !== part) node.setAttribute('data-ds-part', part);
  }

  function clearDsParts() {
    document.documentElement?.removeAttribute?.('data-codex-skin');
    try {
      document.querySelectorAll('[data-ds-part]').forEach(node => {
        if (!isCodexToolsNode(node)) node.removeAttribute('data-ds-part');
      });
    } catch {}
  }

  function tagDreamSkinParts() {
    const e = state.enhance || {};
    if (e.skinPaused) {
      clearDsParts();
      return;
    }
    const query = sel => {
      try { return [...document.querySelectorAll(sel)]; }
      catch { return []; }
    };
    setDsPart(document.documentElement, 'root');
    for (const el of query('aside.app-shell-left-panel, aside')) {
      setDsPart(el, 'sidebar');
    }
    for (const el of query('main')) {
      setDsPart(el, 'main');
    }
    for (const el of query('header')) {
      setDsPart(el, 'header');
    }
    const card = getComposerCard();
    if (card) setDsPart(card, 'composer');
    for (const el of query('.thread-scroll-container')) {
      setDsPart(el, 'thread');
    }
    for (const el of query('[data-message-author-role], [data-local-conversation-user-anchor], [data-local-conversation-final-assistant]')) {
      setDsPart(el, 'message');
    }
    for (const el of query('[role="dialog"]')) {
      setDsPart(el, 'dialog');
    }
    for (const el of query('[role="menu"], [data-radix-popper-content-wrapper]')) {
      setDsPart(el, 'popover');
    }
    for (const el of query('[role="main"]')) {
      setDsPart(el, 'home');
    }
  }

  function ensureStyle(id, css) {
    let tag = document.getElementById(id);
    if (!css) {
      if (tag) tag.remove();
      return;
    }
    if (!tag) {
      tag = document.createElement('style');
      tag.id = id;
      (document.head || document.documentElement).appendChild(tag);
    }
    if (tag.textContent !== css) tag.textContent = css;
  }

  function formatDurationSec(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    if (s < 60) return s + 's';
    return Math.floor(s / 60) + 'm ' + String(s % 60).padStart(2, '0') + 's';
  }

  function formatDurationZh(sec) {
    const v = Number(sec);
    if (!Number.isFinite(v) || v <= 0) return '—';
    if (v >= 60) {
      const m = Math.floor(v / 60);
      const s = Math.round(v % 60);
      return `${m}分${s}秒`;
    }
    return `${v.toFixed(1)}秒`;
  }

  function formatElapsed(startedAt) {
    const start = Number(startedAt);
    if (!Number.isFinite(start) || start <= 0) return '';
    return formatDurationSec((Date.now() - start) / 1000);
  }

  function formatTokensShort(n, suffix = ' tok') {
    const val = Number(n);
    if (!Number.isFinite(val) || val < 0) return '—';
    if (val >= 1_000_000_000) return `${(val / 1_000_000_000).toFixed(2).replace(/\.?0+$/, '')}B${suffix}`;
    if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M${suffix}`;
    if (val >= 1_000) return `${(val / 1_000).toFixed(1).replace(/\.0$/, '')}K${suffix}`;
    return `${Math.round(val)}${suffix}`;
  }

  function formatTokensExact(n) {
    const val = Number(n);
    if (!Number.isFinite(val) || val < 0) return '—';
    return Math.round(val).toLocaleString('en-US') + ' tok';
  }

  function formatPercent(n) {
    const val = Number(n);
    if (!Number.isFinite(val)) return '—';
    return `${val.toFixed(1).replace(/\.0$/, '')}%`;
  }

  function formatUsd(n) {
    const val = Number(n);
    if (!Number.isFinite(val) || val <= 0) return '$0.00';
    if (val < 0.01) return `$${val.toFixed(4)}`;
    return `$${val.toFixed(2)}`;
  }

  function formatBytesShort(n) {
    const val = Math.max(0, Number(n) || 0);
    if (val < 1024) return `${Math.round(val)} B`;
    if (val < 1048576) return `${(val / 1024).toFixed(1)} KB`;
    if (val < 1073741824) return `${(val / 1048576).toFixed(1)} MB`;
    return `${(val / 1073741824).toFixed(2)} GB`;
  }

  function formatBalanceText(raw) {
    const s = String(raw || '').trim();
    const neg = /^([$\u00a5])\s*-\s*(.+)$/.exec(s);
    if (neg) return `-${neg[1]}${neg[2]}`;
    return s;
  }

  function parseBalanceNumber(raw) {
    const cleaned = String(raw || '').replace(/[^0-9.\-]/g, '');
    if (!cleaned || cleaned === '-') return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }

  function formatResetTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return '';
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${mm}/${dd} ${hh}:${mi} 重置`;
  }

  function formatClock(ms) {
    const d = new Date(ms);
    if (!Number.isFinite(d.getTime())) return '';
    return [d.getHours(), d.getMinutes(), d.getSeconds()]
      .map(v => String(v).padStart(2, '0'))
      .join(':');
  }

  function makeChartIcon(size = 12) {
    return makeSvg(size, [
      ['path', { d: 'M2.2,9.8 L2.2,6.2', stroke: 'currentColor', 'stroke-width': 1.35, 'stroke-linecap': 'round' }],
      ['path', { d: 'M6,9.8 L6,2.6', stroke: 'currentColor', 'stroke-width': 1.35, 'stroke-linecap': 'round' }],
      ['path', { d: 'M9.8,9.8 L9.8,4.6', stroke: 'currentColor', 'stroke-width': 1.35, 'stroke-linecap': 'round' }],
    ]);
  }

  function makeRefreshIcon(size = 12) {
    return makeSvg(size, [
      ['path', { d: 'M9.8,5.8 A3.8,3.8 0 1 1 8.8,3.3', stroke: 'currentColor', 'stroke-width': 1.2, 'stroke-linecap': 'round' }],
      ['path', { d: 'M9.2,1.8 L9.2,3.6 L7.4,3.6', stroke: 'currentColor', 'stroke-width': 1.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
    ]);
  }

  function makeChevronIcon(open) {
    return makeSvg(10, [
      ['path', {
        d: open ? 'M2.2,6.5 L5,3.5 L7.8,6.5' : 'M2.2,3.8 L5,6.8 L7.8,3.8',
        stroke: 'currentColor',
        'stroke-width': 1.3,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }],
    ], '0 0 10 10');
  }

  function getTitlebarGeometry() {
    let rect = null;
    try {
      const wco = navigator.windowControlsOverlay;
      if (wco && wco.visible && typeof wco.getTitlebarAreaRect === 'function') {
        const r = wco.getTitlebarAreaRect();
        if (r && r.width > 0 && r.height > 0) rect = r;
      }
    } catch {}
    const rightInset = rect
      ? Math.max(110, Math.min(220, Math.round(window.innerWidth - rect.right)))
      : 144;
    const barHeight = rect
      ? Math.max(28, Math.min(48, Math.round(rect.height)))
      : 36;
    const availWidth = rect ? Math.round(rect.width) : Math.max(0, window.innerWidth - rightInset);
    return { rightInset, barHeight, availWidth };
  }

  function makeSvg(size, children, viewBox = '0 0 12 12') {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.flex = '0 0 ' + size + 'px';
    for (const [tag, attrs] of children) {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      svg.appendChild(node);
    }
    return svg;
  }

  function makeGaugeIcon() {
    return makeSvg(12, [
      ['path', { d: 'M2.2,9.2 A4.6,4.6 0 1 1 9.8,9.2', stroke: 'currentColor', 'stroke-width': 1.15, 'stroke-linecap': 'round' }],
      ['path', { d: 'M6,6.8 L8.1,4.6', stroke: 'currentColor', 'stroke-width': 1.15, 'stroke-linecap': 'round' }],
    ]);
  }

  function makeDatabaseIcon() {
    return makeSvg(12, [
      ['ellipse', { cx: 6, cy: 3.1, rx: 4, ry: 1.35, stroke: 'currentColor', 'stroke-width': 1.1 }],
      ['path', { d: 'M2,3.1 L2,8.9 A4,1.35 0 0 0 10,8.9 L10,3.1', stroke: 'currentColor', 'stroke-width': 1.1 }],
      ['path', { d: 'M2,6 A4,1.35 0 0 0 10,6', stroke: 'currentColor', 'stroke-width': 1.1 }],
    ]);
  }

  function makeProgressRing(pct) {
    const val = Math.max(0, Math.min(100, Number(pct) || 0));
    const strokeColor = val >= 85 ? '#f87171' : val >= 65 ? '#eab308' : 'currentColor';
    const r = 4.8;
    const c = 2 * Math.PI * r;
    const dashOffset = c * (1 - val / 100);
    return makeSvg(12, [
      ['circle', { cx: 6, cy: 6, r, stroke: 'currentColor', 'stroke-opacity': 0.22, 'stroke-width': 1.4 }],
      ...(val > 0.2 ? [['circle', {
        cx: 6, cy: 6, r,
        stroke: strokeColor,
        'stroke-width': 1.4,
        'stroke-linecap': 'round',
        'stroke-dasharray': c.toFixed(2),
        'stroke-dashoffset': dashOffset.toFixed(2),
        transform: 'rotate(-90 6 6)',
      }]] : []),
    ]);
  }

  function applyTheme() {
    const e = state.enhance || {};
    const paused = e.skinPaused === true;
    const ap = e.appearance && typeof e.appearance === 'object' ? e.appearance : {};
    const st = ap.surfaceTransparency && typeof ap.surfaceTransparency === 'object' ? ap.surfaceTransparency : {};
    const themeColors = state.assets?.activeTheme?.colors && typeof state.assets.activeTheme.colors === 'object'
      ? state.assets.activeTheme.colors
      : {};
    const rawAccent = paused ? '' : (
      /^#[0-9a-fA-F]{6}$/.test(ap.accentColor || '') ? ap.accentColor
        : (/^#[0-9a-fA-F]{6}$/.test(e.accent || '') ? e.accent : '')
    );
    const presetCss = paused ? '' : (THEMES[e.theme] || '');
    const hasWallpaper = !paused && Boolean(
      (state.assets?.activeTheme && state.assets?.wallpaperUrl) ||
      (e.wallpaperEnabled && state.assets?.wallpaperUrl)
    );
    const skinActive = !paused && Boolean(
      hasWallpaper ||
      state.assets?.activeTheme ||
      e.appearancePreset ||
      (e.theme && e.theme !== 'default') ||
      rawAccent ||
      e.customCss
    );
    const dark = isCodexThemeDark();

    if (skinActive) {
      document.documentElement?.setAttribute?.('data-codex-skin', 'active');
    } else {
      document.documentElement?.removeAttribute?.('data-codex-skin');
    }

    const composerRgb = hexToRgbTriplet(ap.composerColor, dark ? '13 21 36' : '248 249 252');
    const menuRgb = hexToRgbTriplet(ap.menuColor, dark ? '13 21 36' : '255 255 255');
    const overlayRgb = hexToRgbTriplet(ap.overlayColor, dark ? '0 0 0' : '255 255 255');
    const sidebarAlpha = transparencyToAlpha(st.sidebar, 75);
    const messageAlpha = transparencyToAlpha(st.message, 100);
    const messageFocusAlpha = transparencyToAlpha(st.messageFocused, 92);
    const composerAlpha = transparencyToAlpha(st.composer, 45);
    const composerFocusAlpha = transparencyToAlpha(st.composerFocused, 35);
    const menuAlpha = transparencyToAlpha(ap.menuTransparency, 45);
    const composerBlur = Math.max(0, Math.min(60, Math.round(Number(ap.composerBlur ?? 14))));
    const menuBlur = Math.max(0, Math.min(60, Math.round(Number(ap.menuBlur ?? 14))));
    const borderAlpha = (Math.max(0, Math.min(100, Number(ap.borderOpacity ?? 35))) / 100).toFixed(3);
    const textColor = /^#[0-9a-fA-F]{6}$/.test(ap.textColor || '') ? ap.textColor : '';
    const mutedColor = /^#[0-9a-fA-F]{6}$/.test(ap.mutedColor || '') ? ap.mutedColor : '';
    const caretColor = /^#[0-9a-fA-F]{6}$/.test(ap.caretColor || '') ? ap.caretColor : rawAccent;
    const focusX = Math.max(0, Math.min(100, Math.round(Number(ap.imageFocusX ?? 50))));
    const focusY = Math.max(0, Math.min(100, Math.round(Number(ap.imageFocusY ?? 50))));
    const zoom = (Math.max(100, Math.min(200, Math.round(Number(ap.imageZoom ?? 100)))) / 100).toFixed(2);
    const overlayOpacity = (Math.max(0, Math.min(100, Number(ap.overlayOpacity ?? 45))) / 100).toFixed(3);
    const borderLine = dark ? `rgba(255,255,255,${borderAlpha})` : `rgba(0,0,0,${borderAlpha})`;

    const dsVars = skinActive ? `
      html[data-codex-skin="active"] {
        --ds-theme-color-background: ${themeColors.background || (dark ? '#0f1117' : '#f7f7fa')};
        --ds-theme-color-panel: ${themeColors.panel || `rgb(${composerRgb} / ${composerAlpha})`};
        --ds-theme-color-panel-alt: ${themeColors.panelAlt || `rgb(${menuRgb} / ${menuAlpha})`};
        --ds-theme-color-accent: ${rawAccent || themeColors.accent || '#67dce7'};
        --ds-theme-color-accent-alt: ${themeColors.accentAlt || rawAccent || '#4f8cff'};
        --ds-theme-color-secondary: ${themeColors.secondary || '#94a3b8'};
        --ds-theme-color-highlight: ${themeColors.highlight || rawAccent || '#67dce7'};
        --ds-theme-color-text: ${textColor || themeColors.text || (dark ? '#f4f4f8' : '#18181b')};
        --ds-theme-color-muted: ${mutedColor || themeColors.muted || (dark ? '#c5cbd7' : '#64748b')};
        --ds-theme-color-line: ${themeColors.line || borderLine};
        --ds-theme-surface-opacity: ${composerAlpha};
        --ds-theme-surface-blur: ${composerBlur}px;
        --ds-theme-surface-border-alpha: ${borderAlpha};
        --ds-theme-image-focus-x: ${focusX}%;
        --ds-theme-image-focus-y: ${focusY}%;
        --ds-theme-image-zoom: ${zoom};
        --ds-theme-image-dim: ${overlayOpacity};
      }
    ` : '';

    const glassCss = hasWallpaper ? `
      #root { position: relative; z-index: 1; background: transparent !important; }
      body, main, [class*="app-shell"], [class*="bg-surface"] { background-color: transparent !important; }
      html[data-codex-skin="active"] [data-ds-part="sidebar"]:not([id^="codex-tools-"]) {
        background-color: rgb(${overlayRgb} / ${sidebarAlpha}) !important;
        border-right-color: ${borderLine} !important;
      }
      html[data-codex-skin="active"] [data-ds-part="header"]:not([id^="codex-tools-"]) {
        background-color: transparent !important;
        border-bottom-color: ${borderLine} !important;
      }
      html[data-codex-skin="active"] [data-ds-part="composer"]:not([id^="codex-tools-"]) {
        background-color: rgb(${composerRgb} / ${composerAlpha}) !important;
        backdrop-filter: blur(${composerBlur}px) saturate(110%) !important;
        border-color: ${borderLine} !important;
      }
      html[data-codex-skin="active"] [data-ds-part="composer"]:not([id^="codex-tools-"]):focus-within {
        background-color: rgb(${composerRgb} / ${composerFocusAlpha}) !important;
      }
      html[data-codex-skin="active"] [data-ds-part="message"]:not([id^="codex-tools-"]) {
        background-color: ${Number(st.message ?? 100) >= 100 ? 'transparent' : `rgb(${composerRgb} / ${messageAlpha})`} !important;
      }
      html[data-codex-skin="active"] [data-ds-part="message"]:not([id^="codex-tools-"]):is(:hover, :focus-within) {
        background-color: ${Number(st.messageFocused ?? 92) >= 100 ? 'transparent' : `rgb(${composerRgb} / ${messageFocusAlpha})`} !important;
      }
      html[data-codex-skin="active"] :is([data-ds-part="popover"], [data-ds-part="dialog"]):not([id^="codex-tools-"]) {
        background-color: rgb(${menuRgb} / ${menuAlpha}) !important;
        backdrop-filter: blur(${menuBlur}px) !important;
        border-color: ${borderLine} !important;
      }
      ${textColor ? `html[data-codex-skin="active"] :is(body, [data-ds-part="sidebar"], [data-ds-part="main"], [data-ds-part="composer"]):not([id^="codex-tools-"]) { color: ${textColor}; }` : ''}
      ${mutedColor ? `html[data-codex-skin="active"] :is(time[datetime], .text-secondary, .text-tertiary):not([id^="codex-tools-"]) { color: ${mutedColor}; }` : ''}
      ${caretColor ? `html[data-codex-skin="active"] [data-ds-part="composer"] :is(textarea, input, [contenteditable="true"]) { caret-color: ${caretColor} !important; }` : ''}
    ` : '';

    const css = `
      ${rawAccent ? `:root { --ct-accent: ${rawAccent}; }` : ''}
      ${dsVars}
      ${presetCss}
      ${glassCss}
      #codex-tools-wallpaper {
        position: fixed;
        inset: -24px;
        z-index: 0;
        pointer-events: none;
        background-size: cover;
        background-repeat: no-repeat;
        transition: opacity 0.25s ease;
      }
      #codex-tools-wallpaper-scrim {
        position: fixed;
        inset: 0;
        z-index: 0;
        pointer-events: none;
      }
      #codex-tools-status {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 6px;
        width: 100%;
        box-sizing: border-box;
        padding: 0 12px 6px 4px;
        background: transparent;
        border: 0;
        pointer-events: none;
        user-select: none;
        font: 12px/1.25 'Segoe UI Variable Text', 'Segoe UI', 'Microsoft YaHei UI', sans-serif;
        font-variant-numeric: tabular-nums;
      }
      #codex-tools-status .ct-st-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        flex: 0 0 7px;
        background: var(--ct-st-color, #f59e0b);
        animation: ct-st-pulse 1.4s ease-in-out infinite;
      }
      #codex-tools-status.ct-st-done .ct-st-dot { animation: none; opacity: 0.85; }
      #codex-tools-status .ct-st-label { color: inherit; opacity: 0.88; font-weight: 500; }
      #codex-tools-status .ct-st-meta { color: inherit; opacity: 0.56; }
      @keyframes ct-st-pulse {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.45; transform: scale(0.86); }
      }
      #codex-tools-usage {
        display: flex;
        align-items: center;
        justify-content: center;
        flex-wrap: wrap;
        gap: 4px 10px;
        width: 100%;
        box-sizing: border-box;
        padding: 4px 4px 0;
        margin-bottom: -10px;
        min-height: 32px;
        background: transparent;
        border: 0;
        user-select: none;
        font: 12px/1.3 'Segoe UI Variable Text', 'Segoe UI', 'Microsoft YaHei UI', sans-serif;
        font-variant-numeric: tabular-nums;
      }
      #codex-tools-usage .ct-seg {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        appearance: none;
        border: 0;
        background: transparent;
        color: inherit;
        opacity: 0.68;
        font: inherit;
        min-height: 28px;
        padding: 5px 10px;
        border-radius: 8px;
        box-sizing: border-box;
        cursor: pointer;
        transition: opacity 0.12s, background-color 0.12s;
      }
      #codex-tools-usage .ct-seg:hover,
      #codex-tools-usage .ct-seg.ct-active {
        opacity: 0.98;
        background-color: ${dark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)'};
      }
      #codex-tools-usage .ct-sep { opacity: 0.42; margin: 0 1px; }
      #codex-tools-usage .ct-val { font-weight: 500; }
      #codex-tools-usage .ct-warn { color: #eab308; }
      #codex-tools-usage .ct-high { color: #f87171; }
      #codex-tools-popover {
        position: fixed;
        z-index: 2147483005;
        min-width: 248px;
        max-width: 310px;
        padding: 12px 14px;
        border-radius: 12px;
        background: ${dark ? 'rgba(30, 30, 35, 0.97)' : 'rgba(255, 255, 255, 0.98)'};
        color: ${dark ? '#f0f0f5' : '#18181b'};
        border: 1px solid ${dark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.10)'};
        box-shadow: 0 14px 36px ${dark ? 'rgba(0,0,0,0.48)' : 'rgba(0,0,0,0.14)'};
        backdrop-filter: blur(16px);
        font: 12.5px/1.4 'Segoe UI Variable Text', 'Segoe UI', 'Microsoft YaHei UI', sans-serif;
        font-variant-numeric: tabular-nums;
      }
      #codex-tools-popover .ct-pop-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 14px;
        padding-bottom: 8px;
        margin-bottom: 8px;
        border-bottom: 1px solid ${dark ? 'rgba(255,255,255,0.09)' : 'rgba(0,0,0,0.08)'};
      }
      #codex-tools-popover .ct-pop-title {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-weight: 600;
        opacity: 0.94;
      }
      #codex-tools-popover .ct-pop-total { font-weight: 600; }
      #codex-tools-popover .ct-pop-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 3px 0;
      }
      #codex-tools-popover .ct-pop-label {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        opacity: 0.65;
      }
      #codex-tools-popover .ct-pop-value { font-weight: 500; opacity: 0.92; }
      #codex-tools-popover .ct-pop-bar {
        display: flex;
        height: 4px;
        width: 100%;
        border-radius: 999px;
        overflow: hidden;
        background: ${dark ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.08)'};
        margin: 6px 0 10px;
      }
      #codex-tools-popover .ct-dot {
        width: 7px;
        height: 7px;
        border-radius: 2px;
        flex: 0 0 7px;
      }
      #codex-tools-popover .ct-pop-note {
        margin-top: 6px;
        font-size: 11px;
        opacity: 0.45;
        text-align: right;
      }
      #codex-tools-topbar {
        position: fixed;
        z-index: 2147483004;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 26px;
        padding: 0 9px;
        border-radius: 7px;
        border: 1px solid ${dark ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.09)'};
        background: ${dark ? 'rgba(255,255,255,0.055)' : 'rgba(0,0,0,0.045)'};
        color: ${dark ? 'rgba(244,244,248,0.84)' : 'rgba(24,24,27,0.82)'};
        font: 11.5px/1 'Segoe UI Variable Text', 'Segoe UI', 'Microsoft YaHei UI', sans-serif;
        font-variant-numeric: tabular-nums;
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
        -webkit-app-region: no-drag;
        app-region: no-drag;
        transition: background-color 0.12s, border-color 0.12s, color 0.12s;
      }
      #codex-tools-topbar:hover,
      #codex-tools-topbar.ct-active {
        background: ${dark ? 'rgba(255,255,255,0.11)' : 'rgba(0,0,0,0.08)'};
        border-color: ${dark ? 'rgba(255,255,255,0.18)' : 'rgba(0,0,0,0.15)'};
        color: ${dark ? '#ffffff' : '#09090b'};
      }
      #codex-tools-topbar .ct-tb-sep { opacity: 0.4; }
      #codex-tools-topbar .ct-tb-val { font-weight: 600; }
      #codex-tools-topbar .ct-tb-ok { color: ${dark ? '#4ade80' : '#16a34a'}; }
      #codex-tools-topbar .ct-tb-warn { color: ${dark ? '#fbbf24' : '#d97706'}; }
      #codex-tools-overview-pop {
        position: fixed;
        z-index: 2147483006;
        width: 348px;
        max-width: calc(100vw - 16px);
        max-height: calc(100vh - 56px);
        overflow-y: auto;
        box-sizing: border-box;
        padding: 13px 14px;
        border-radius: 12px;
        background: ${dark ? 'rgba(28, 28, 33, 0.97)' : 'rgba(255, 255, 255, 0.98)'};
        color: ${dark ? '#f0f0f5' : '#18181b'};
        border: 1px solid ${dark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.10)'};
        box-shadow: 0 16px 40px ${dark ? 'rgba(0,0,0,0.52)' : 'rgba(0,0,0,0.16)'};
        backdrop-filter: blur(18px);
        font: 12.5px/1.4 'Segoe UI Variable Text', 'Segoe UI', 'Microsoft YaHei UI', sans-serif;
        font-variant-numeric: tabular-nums;
      }
      #codex-tools-overview-pop .ct-ov-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding-bottom: 9px;
        margin-bottom: 10px;
        border-bottom: 1px solid ${dark ? 'rgba(255,255,255,0.09)' : 'rgba(0,0,0,0.08)'};
      }
      #codex-tools-overview-pop .ct-ov-title {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-weight: 600;
        font-size: 13px;
      }
      #codex-tools-overview-pop .ct-ov-date {
        font-weight: 400;
        font-size: 11px;
        opacity: 0.48;
      }
      #codex-tools-overview-pop .ct-ov-refresh {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        appearance: none;
        border: 1px solid ${dark ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.10)'};
        background: ${dark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.035)'};
        color: inherit;
        font: 11px/1 inherit;
        padding: 5px 8px;
        border-radius: 6px;
        cursor: pointer;
        opacity: 0.85;
      }
      #codex-tools-overview-pop .ct-ov-refresh:hover {
        opacity: 1;
        background: ${dark ? 'rgba(255,255,255,0.11)' : 'rgba(0,0,0,0.075)'};
      }
      #codex-tools-overview-pop .ct-spin svg {
        animation: ct-ov-spin 0.8s linear infinite;
      }
      @keyframes ct-ov-spin {
        from { transform: rotate(0deg); }
        to { transform: rotate(360deg); }
      }
      #codex-tools-overview-pop .ct-ov-kpis {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 7px;
        margin-bottom: 11px;
      }
      #codex-tools-overview-pop .ct-ov-kpi {
        padding: 8px 9px;
        border-radius: 9px;
        background: ${dark ? 'rgba(255,255,255,0.045)' : 'rgba(0,0,0,0.035)'};
        border: 1px solid ${dark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.05)'};
      }
      #codex-tools-overview-pop .ct-ov-kpi-label {
        font-size: 11px;
        opacity: 0.56;
        margin-bottom: 3px;
      }
      #codex-tools-overview-pop .ct-ov-kpi-val {
        font-size: 15.5px;
        font-weight: 600;
        line-height: 1.2;
      }
      #codex-tools-overview-pop .ct-ov-kpi-sub {
        font-size: 10.5px;
        opacity: 0.50;
        margin-top: 3px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #codex-tools-overview-pop .ct-ov-section-title {
        font-size: 11px;
        font-weight: 600;
        opacity: 0.52;
        margin: 10px 0 4px;
        padding-top: 8px;
        border-top: 1px solid ${dark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.07)'};
      }
      #codex-tools-overview-pop .ct-ov-list {
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      #codex-tools-overview-pop .ct-ov-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 3px 0;
      }
      #codex-tools-overview-pop .ct-ov-label {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        opacity: 0.70;
        min-width: 0;
      }
      #codex-tools-overview-pop .ct-ov-sub {
        font-size: 10.5px;
        opacity: 0.55;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #codex-tools-overview-pop .ct-ov-val {
        font-weight: 500;
        opacity: 0.94;
        text-align: right;
        white-space: nowrap;
      }
      #codex-tools-overview-pop .ct-ov-ok { color: ${dark ? '#4ade80' : '#16a34a'}; }
      #codex-tools-overview-pop .ct-ov-warn { color: ${dark ? '#fbbf24' : '#d97706'}; }
      #codex-tools-overview-pop .ct-ov-bad { color: ${dark ? '#f87171' : '#dc2626'}; }
      #codex-tools-overview-pop .ct-ov-quota-item {
        padding: 4px 0;
      }
      #codex-tools-overview-pop .ct-ov-quota-bar {
        height: 3px;
        width: 100%;
        border-radius: 999px;
        overflow: hidden;
        background: ${dark ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.08)'};
        margin-top: 4px;
      }
      #codex-tools-overview-pop .ct-ov-quota-fill {
        height: 100%;
        border-radius: 999px;
      }
      #codex-tools-overview-pop .ct-ov-quota-meta {
        font-size: 10.5px;
        opacity: 0.48;
        margin-top: 2px;
      }
      #codex-tools-overview-pop .ct-ov-err {
        font-size: 11px;
        color: ${dark ? '#fca5a5' : '#b91c1c'};
        background: ${dark ? 'rgba(248,113,113,0.12)' : 'rgba(220,38,38,0.08)'};
        border-radius: 7px;
        padding: 5px 8px;
        margin-bottom: 6px;
      }
      #codex-tools-overview-pop .ct-ov-empty {
        font-size: 11.5px;
        opacity: 0.48;
        padding: 4px 0;
      }
      #codex-tools-overview-pop .ct-ov-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        margin-top: 10px;
        padding-top: 8px;
        border-top: 1px solid ${dark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.07)'};
        font-size: 11px;
        opacity: 0.56;
      }
      #codex-tools-welcome {
        display: flex;
        flex-direction: column;
        align-items: center;
        text-align: center;
        gap: 8px;
        padding: 12px 16px 20px;
        pointer-events: none;
        user-select: none;
      }
      #codex-tools-welcome img {
        max-width: 120px;
        max-height: 120px;
        border-radius: 18px;
        object-fit: cover;
        box-shadow: 0 8px 24px rgba(0,0,0,0.22);
      }
      #codex-tools-welcome h2 {
        margin: 4px 0 0;
        font: 600 20px/1.3 'Segoe UI Variable Display', 'Segoe UI', 'Microsoft YaHei UI', sans-serif;
        opacity: 0.92;
      }
      #codex-tools-welcome p {
        margin: 0;
        font: 13px/1.45 'Segoe UI Variable Text', 'Segoe UI', 'Microsoft YaHei UI', sans-serif;
        opacity: 0.62;
        max-width: 480px;
      }
      #codex-tools-splash {
        position: fixed;
        inset: 0;
        z-index: 2147483010;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 12px;
        background: ${dark ? 'rgba(11, 11, 15, 0.96)' : 'rgba(248, 248, 252, 0.96)'};
        color: ${dark ? '#f4f4f8' : '#18181b'};
        backdrop-filter: blur(18px);
        transition: opacity 0.35s ease;
        cursor: pointer;
      }
      #codex-tools-splash.ct-fade { opacity: 0; pointer-events: none; }
      #codex-tools-splash img {
        max-width: 240px;
        max-height: 180px;
        border-radius: 20px;
        object-fit: cover;
        box-shadow: 0 18px 48px rgba(0,0,0,0.32);
      }
      #codex-tools-splash h1 {
        margin: 0;
        font: 600 22px/1.3 'Segoe UI Variable Display', 'Segoe UI', 'Microsoft YaHei UI', sans-serif;
      }
      #codex-tools-splash p {
        margin: 0;
        font: 13.5px/1.4 'Segoe UI Variable Text', 'Segoe UI', 'Microsoft YaHei UI', sans-serif;
        opacity: 0.65;
      }
      #codex-tools-toast {
        position: fixed;
        top: 16px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 2147483012;
        padding: 8px 14px;
        border-radius: 8px;
        background: #23232a;
        color: #f4f4f8;
        border: 1px solid rgba(255,255,255,0.14);
        font: 12.5px/1.3 'Segoe UI Variable Text', 'Segoe UI', 'Microsoft YaHei UI', sans-serif;
        box-shadow: 0 8px 24px rgba(0,0,0,0.35);
      }
    `;
    ensureStyle('codex-tools-theme', css);
    const safeCss = paused ? '' : String(state.assets?.activeTheme?.safeCssCompiled || '');
    ensureStyle('codex-tools-dreamskin-css', safeCss);
    ensureStyle('codex-tools-custom-css', !paused && typeof e.customCss === 'string' ? e.customCss.slice(0, 8192) : '');
  }

  function isCodexThemeDark() {
    return isDarkTheme();
  }

  function cleanupLegacyArtifacts() {
    for (const id of ['codex-tools-chips', 'codex-tools-kanban-tab', 'codex-tools-kanban']) {
      document.getElementById(id)?.remove();
    }
    document.querySelectorAll('.ct-rewind-btn').forEach(b => b.remove());
    document.querySelectorAll('.ct-rewind-wrap').forEach(el => el.classList.remove('ct-rewind-wrap'));
    document.querySelectorAll('[data-ct-dot]').forEach(el => {
      el.removeAttribute('data-ct-dot');
      el.style.removeProperty('--ct-dot-color');
    });
  }

  function renderWallpaper() {
    const e = state.enhance || {};
    const ap = e.appearance && typeof e.appearance === 'object' ? e.appearance : {};
    const url = state.assets?.wallpaperUrl || '';
    const active = !e.skinPaused && Boolean(url && (e.wallpaperEnabled || state.assets?.activeTheme));
    const existing = document.getElementById('codex-tools-wallpaper');
    const existingScrim = document.getElementById('codex-tools-wallpaper-scrim');
    if (!active) {
      if (existing) existing.remove();
      if (existingScrim) existingScrim.remove();
      return;
    }
    let layer = existing;
    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'codex-tools-wallpaper';
      document.body.prepend(layer);
    }
    const opacity = state.assets?.activeTheme
      ? 1
      : Math.max(0.05, Math.min(0.85, Number(e.wallpaperOpacity) || 0.26));
    const blur = Math.max(0, Math.min(24, Number(e.wallpaperBlur) || 0));
    const focusX = Math.max(0, Math.min(100, Math.round(Number(ap.imageFocusX ?? 50))));
    const focusY = Math.max(0, Math.min(100, Math.round(Number(ap.imageFocusY ?? 50))));
    const zoom = (Math.max(100, Math.min(200, Math.round(Number(ap.imageZoom ?? 100)))) / 100).toFixed(2);
    layer.style.backgroundImage = `url("${url.replace(/"/g, '%22')}")`;
    layer.style.backgroundPosition = `${focusX}% ${focusY}%`;
    layer.style.transformOrigin = `${focusX}% ${focusY}%`;
    layer.style.transform = `scale(${zoom})`;
    layer.style.opacity = String(opacity);
    layer.style.filter = blur > 0 ? `blur(${blur}px)` : 'none';

    let scrim = existingScrim;
    if (!scrim) {
      scrim = document.createElement('div');
      scrim.id = 'codex-tools-wallpaper-scrim';
      layer.after ? layer.after(scrim) : document.body.prepend(scrim);
    }
    const ovRgb = hexToRgbTriplet(ap.overlayColor, isDarkTheme() ? '0 0 0' : '255 255 255');
    const ovAlpha = (Math.max(0, Math.min(100, Number(ap.overlayOpacity ?? 45))) / 100).toFixed(3);
    const safeArea = ap.safeArea;
    if (safeArea === 'left') {
      scrim.style.background = `linear-gradient(90deg, rgb(${ovRgb} / 0.58) 0%, rgb(${ovRgb} / 0.22) 52%, transparent 100%), rgb(${ovRgb} / ${ovAlpha})`;
    } else if (safeArea === 'right') {
      scrim.style.background = `linear-gradient(270deg, rgb(${ovRgb} / 0.58) 0%, rgb(${ovRgb} / 0.22) 52%, transparent 100%), rgb(${ovRgb} / ${ovAlpha})`;
    } else {
      scrim.style.background = `rgb(${ovRgb} / ${ovAlpha})`;
    }
  }

  function maybeShowSplash() {
    if (window.__codexToolsSplashShown) return;
    const e = state.enhance || {};
    const url = state.assets?.splashUrl || '';
    const title = (e.welcomeTitle || '').trim();
    const subtitle = (e.welcomeSubtitle || '').trim();
    if (!e.splashEnabled || (!url && !title)) return;
    window.__codexToolsSplashShown = true;

    const overlay = document.createElement('div');
    overlay.id = 'codex-tools-splash';
    if (url) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = '';
      overlay.appendChild(img);
    }
    if (title) {
      const h1 = document.createElement('h1');
      h1.textContent = title;
      overlay.appendChild(h1);
    }
    if (subtitle) {
      const p = document.createElement('p');
      p.textContent = subtitle;
      overlay.appendChild(p);
    }
    const dismiss = () => {
      clearTimeout(splashTimer);
      overlay.classList.add('ct-fade');
      setTimeout(() => overlay.remove(), 380);
    };
    overlay.addEventListener('click', dismiss, { once: true });
    document.body.appendChild(overlay);
    const ms = Math.max(400, Math.min(4000, Number(e.splashDurationMs) || 1200));
    splashTimer = setTimeout(dismiss, ms);
  }

  function renderWelcomeBanner() {
    const existing = document.getElementById('codex-tools-welcome');
    const e = state.enhance || {};
    const url = state.assets?.splashUrl || '';
    const title = (e.welcomeTitle || '').trim();
    const subtitle = (e.welcomeSubtitle || '').trim();
    const hasMessages = [...document.querySelectorAll('[data-message-author-role]')].some(isElementVisible);
    const hasTitle = Boolean(getTitle());
    if (!e.welcomeEnabled || (!url && !title && !subtitle) || hasMessages || hasTitle) {
      if (existing) existing.remove();
      return;
    }
    const card = getComposerCard();
    if (!card || !card.parentElement) return;
    let hero = existing;
    if (!hero) {
      hero = document.createElement('div');
      hero.id = 'codex-tools-welcome';
    }
    hero.replaceChildren();
    if (url) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = '';
      hero.appendChild(img);
    }
    if (title) {
      const h2 = document.createElement('h2');
      h2.textContent = title;
      hero.appendChild(h2);
    }
    if (subtitle) {
      const p = document.createElement('p');
      p.textContent = subtitle;
      hero.appendChild(p);
    }
    const dock = getComposerDock(card);
    if (dock) {
      const anchor = dock.firstElementChild === hero ? hero.nextElementSibling : dock.firstElementChild;
      if (hero.parentElement !== dock || dock.firstElementChild !== hero) {
        dock.insertBefore(hero, anchor || null);
      }
      return;
    }
    const statusBar = document.getElementById('codex-tools-status');
    const anchor = statusBar && statusBar.parentElement === card.parentElement ? statusBar : card;
    if (hero.parentElement !== card.parentElement || hero.nextElementSibling !== anchor) {
      card.parentElement.insertBefore(hero, anchor);
    }
  }

  function updateStatusText(bar) {
    const act = state.activity;
    if (!act || !bar) return;
    const phase = act.phase || 'requesting';
    const isDone = phase === 'done';
    bar.classList.toggle('ct-st-done', isDone);
    bar.style.setProperty('--ct-st-color', STATUS_COLORS[phase] || STATUS_COLORS.requesting);
    const labelEl = bar.querySelector('.ct-st-label');
    const metaEl = bar.querySelector('.ct-st-meta');
    if (labelEl) labelEl.textContent = act.label || (isDone ? '已完成' : '正在请求');
    if (metaEl) {
      const parts = [];
      if (act.model) parts.push(act.model);
      const elapsed = isDone && Number.isFinite(act.durationSec)
        ? formatDurationSec(act.durationSec)
        : formatElapsed(act.startedAt);
      if (elapsed) parts.push(elapsed);
      if (Number(act.tokens) > 0) {
        parts.push((act.approxTokens ? '~' : '') + formatTokensShort(act.tokens));
      }
      if (Number(act.extra) > 0) parts.push('+' + Number(act.extra));
      metaEl.textContent = parts.join(' · ');
    }
  }

  function renderRequestStatus() {
    const existing = document.getElementById('codex-tools-status');
    if (state.enhance?.requestStatus === false || !state.activity) {
      if (existing) existing.remove();
      if (activityTick) {
        clearInterval(activityTick);
        activityTick = null;
      }
      return;
    }
    const composerCard = getComposerCard();
    if (!composerCard || !composerCard.parentElement) return;

    let bar = existing;
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'codex-tools-status';
      const dot = document.createElement('span');
      dot.className = 'ct-st-dot';
      const label = document.createElement('span');
      label.className = 'ct-st-label';
      const meta = document.createElement('span');
      meta.className = 'ct-st-meta';
      bar.append(dot, label, meta);
    }
    updateStatusText(bar);
    const dock = getComposerDock(composerCard);
    if (dock) {
      const welcome = document.getElementById('codex-tools-welcome');
      const welcomeInDock = welcome && welcome.parentElement === dock;
      const targetAnchor = welcomeInDock ? welcome.nextElementSibling : dock.firstElementChild;
      const alreadyPlaced = bar.parentElement === dock && (
        welcomeInDock
          ? bar.previousElementSibling === welcome
          : dock.firstElementChild === bar
      );
      if (!alreadyPlaced) {
        dock.insertBefore(bar, targetAnchor === bar ? bar.nextElementSibling : (targetAnchor || null));
      }
    } else if (bar.parentElement !== composerCard.parentElement || bar.nextElementSibling !== composerCard) {
      composerCard.parentElement.insertBefore(bar, composerCard);
    }
    if (state.activity.phase === 'done') {
      if (activityTick) {
        clearInterval(activityTick);
        activityTick = null;
      }
    } else if (!activityTick) {
      activityTick = setInterval(() => {
        const el = document.getElementById('codex-tools-status');
        if (el && state.activity && state.activity.phase !== 'done') updateStatusText(el);
      }, 500);
    }
  }

  function closePopover() {
    openPopover = null;
    document.getElementById('codex-tools-popover')?.remove();
    document.querySelectorAll('#codex-tools-usage .ct-seg.ct-active').forEach(b => b.classList.remove('ct-active'));
  }

  function closeOverviewPopover() {
    overviewOpen = false;
    document.getElementById('codex-tools-overview-pop')?.remove();
    document.getElementById('codex-tools-topbar')?.classList.remove('ct-active');
  }

  function makeOvRow(label, value, { sub = '', valueClass = '', title = '' } = {}) {
    const row = document.createElement('div');
    row.className = 'ct-ov-row';
    const left = document.createElement('span');
    left.className = 'ct-ov-label';
    const labelSpan = document.createElement('span');
    labelSpan.textContent = label;
    left.appendChild(labelSpan);
    if (sub) {
      const subSpan = document.createElement('span');
      subSpan.className = 'ct-ov-sub';
      subSpan.textContent = sub;
      left.appendChild(subSpan);
    }
    const right = document.createElement('span');
    right.className = 'ct-ov-val' + (valueClass ? ' ' + valueClass : '');
    right.textContent = value;
    if (title) right.title = title;
    row.append(left, right);
    return row;
  }

  function makeOvKpi(label, value, sub, valueClass = '') {
    const card = document.createElement('div');
    card.className = 'ct-ov-kpi';
    const l = document.createElement('div');
    l.className = 'ct-ov-kpi-label';
    l.textContent = label;
    const v = document.createElement('div');
    v.className = 'ct-ov-kpi-val' + (valueClass ? ' ' + valueClass : '');
    v.textContent = value;
    const s = document.createElement('div');
    s.className = 'ct-ov-kpi-sub';
    s.textContent = sub;
    card.append(l, v, s);
    return card;
  }

  function renderOverviewPopover() {
    const existing = document.getElementById('codex-tools-overview-pop');
    const btn = document.getElementById('codex-tools-topbar');
    if (!overviewOpen || state.enhance?.topOverview === false || !btn) {
      if (existing) existing.remove();
      return;
    }

    let pop = existing;
    if (!pop) {
      pop = document.createElement('div');
      pop.id = 'codex-tools-overview-pop';
      pop.addEventListener('mousedown', ev => { ev.stopPropagation(); ev.preventDefault(); });
      document.body.appendChild(pop);
    }
    pop.replaceChildren();

    const ov = state.overview;
    const today = ov?.today || {
      calls: 0, errorCalls: 0, uncachedInputTokens: 0, cacheReadTokens: 0,
      cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0,
      cacheHitPct: null, costUsd: 0, avgTtftSec: null, avgTps: null, sessionCount: 0,
      providers: [],
    };

    // Header
    const head = document.createElement('div');
    head.className = 'ct-ov-head';
    const title = document.createElement('span');
    title.className = 'ct-ov-title';
    title.append(makeChartIcon(13), document.createTextNode('今日 Codex 总览'));
    if (ov?.date) {
      const dateSpan = document.createElement('span');
      dateSpan.className = 'ct-ov-date';
      dateSpan.textContent = ov.date.slice(5).replace('-', '/');
      title.appendChild(dateSpan);
    }
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'ct-ov-refresh' + (overviewLoading ? ' ct-spin' : '');
    refreshBtn.append(makeRefreshIcon(11), document.createTextNode('刷新'));
    refreshBtn.addEventListener('mousedown', ev => { ev.preventDefault(); ev.stopPropagation(); });
    refreshBtn.addEventListener('click', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      overviewLoading = true;
      renderOverviewPopover();
      sendHost({ action: 'refresh_overview', force: true });
    });
    head.append(title, refreshBtn);
    pop.appendChild(head);

    if (ov?.usageError) {
      const err = document.createElement('div');
      err.className = 'ct-ov-err';
      err.textContent = '用量读取异常：' + ov.usageError;
      pop.appendChild(err);
    }

    // 3-tile KPI strip
    const kpis = document.createElement('div');
    kpis.className = 'ct-ov-kpis';
    const tokSub = today.calls > 0
      ? `${today.calls} 次 · ${today.sessionCount} 会话`
      : '今日暂无请求';
    const cacheClass = Number(today.cacheHitPct) >= 80 ? 'ct-ov-ok'
      : (today.cacheHitPct !== null && Number(today.cacheHitPct) < 50 ? 'ct-ov-warn' : '');
    const cacheSub = `读 ${formatTokensShort(today.cacheReadTokens, '')}`;
    const costSub = Number(today.avgTps) > 0
      ? `${today.avgTps} tok/s`
      : (Number(today.avgTtftSec) > 0 ? `TTFT ${today.avgTtftSec}s` : '估算花费');
    kpis.append(
      makeOvKpi('今日 Token', formatTokensShort(today.totalTokens, ''), tokSub),
      makeOvKpi('整体缓存', formatPercent(today.cacheHitPct), cacheSub, cacheClass),
      makeOvKpi('估算花费', formatUsd(today.costUsd), costSub),
    );
    pop.appendChild(kpis);

    // Token breakdown
    const breakdown = document.createElement('div');
    breakdown.className = 'ct-ov-list';
    const outText = today.reasoningTokens > 0
      ? `${formatTokensExact(today.outputTokens)} (含推理 ${formatTokensShort(today.reasoningTokens, '')})`
      : formatTokensExact(today.outputTokens);
    breakdown.append(
      makeOvRow('未缓存输入', formatTokensExact(today.uncachedInputTokens)),
      makeOvRow('缓存读取', formatTokensExact(today.cacheReadTokens)),
      makeOvRow('输出', outText),
    );
    if (today.cacheWriteTokens > 0) {
      breakdown.appendChild(makeOvRow('缓存写入', formatTokensExact(today.cacheWriteTokens)));
    }
    if (today.errorCalls > 0) {
      breakdown.appendChild(makeOvRow('异常请求', `${today.errorCalls} 次`, { valueClass: 'ct-ov-warn' }));
    }
    pop.appendChild(breakdown);

    // Balances & quotas
    const qTitle = document.createElement('div');
    qTitle.className = 'ct-ov-section-title';
    qTitle.textContent = '中转站余额与订阅额度';
    pop.appendChild(qTitle);

    if (ov?.quotasError) {
      const err = document.createElement('div');
      err.className = 'ct-ov-err';
      err.textContent = '余额读取异常：' + ov.quotasError;
      pop.appendChild(err);
    }

    const quotas = Array.isArray(ov?.quotas) ? ov.quotas : [];
    if (quotas.length) {
      const qList = document.createElement('div');
      qList.className = 'ct-ov-list';
      for (const item of quotas) {
        const label = item.name || item.provider;
        const sub = item.kind === 'subscription' ? (item.plan || item.user || '') : '';
        if (item.error) {
          qList.appendChild(makeOvRow(label, '读取失败', { sub, valueClass: 'ct-ov-bad', title: item.error }));
          continue;
        }
        if (Array.isArray(item.windows) && item.windows.length > 0) {
          const w = item.windows[0];
          const rem = w.remaining !== null && Number.isFinite(Number(w.remaining)) ? Math.max(0, Math.min(100, Number(w.remaining))) : null;
          const wrap = document.createElement('div');
          wrap.className = 'ct-ov-quota-item';
          const wText = w.unlimited ? '不限量' : (rem !== null ? `${w.name || '额度'} 剩 ${rem}%` : (w.display || '—'));
          const wClass = rem !== null ? (rem <= 15 ? 'ct-ov-bad' : rem <= 35 ? 'ct-ov-warn' : 'ct-ov-ok') : '';
          wrap.appendChild(makeOvRow(label, wText, { sub, valueClass: wClass }));
          if (rem !== null && !w.unlimited) {
            const bar = document.createElement('div');
            bar.className = 'ct-ov-quota-bar';
            const fill = document.createElement('div');
            fill.className = 'ct-ov-quota-fill';
            fill.style.width = `${rem}%`;
            fill.style.background = rem <= 15 ? '#f87171' : rem <= 35 ? '#fbbf24' : '#22c55e';
            bar.appendChild(fill);
            wrap.appendChild(bar);
          }
          const resetText = formatResetTime(w.resetsAt);
          if (resetText) {
            const meta = document.createElement('div');
            meta.className = 'ct-ov-quota-meta';
            meta.textContent = resetText;
            wrap.appendChild(meta);
          }
          qList.appendChild(wrap);
        } else if (item.balance) {
          const balNum = parseBalanceNumber(item.balance);
          const balClass = balNum !== null && balNum < 0 ? 'ct-ov-bad'
            : (balNum !== null && balNum === 0 ? 'ct-ov-warn' : '');
          qList.appendChild(makeOvRow(label, formatBalanceText(item.balance), { sub, valueClass: balClass }));
        }
      }
      pop.appendChild(qList);
    } else {
      const empty = document.createElement('div');
      empty.className = 'ct-ov-empty';
      empty.textContent = overviewLoading ? '正在读取余额与额度…' : '暂未检测到已配置的余额或订阅';
      pop.appendChild(empty);
    }

    // Today's provider breakdown
    const providers = Array.isArray(today.providers) ? today.providers.slice(0, 4) : [];
    if (providers.length > 0) {
      const pTitle = document.createElement('div');
      pTitle.className = 'ct-ov-section-title';
      pTitle.textContent = '今日分中转站消耗';
      pop.appendChild(pTitle);
      const pList = document.createElement('div');
      pList.className = 'ct-ov-list';
      for (const p of providers) {
        const right = `${formatTokensShort(p.totalTokens, '')} · 缓存 ${formatPercent(p.cacheHitPct)} · ${formatUsd(p.costUsd)}`;
        pList.appendChild(makeOvRow(p.id, right, { sub: `${p.calls}次` }));
      }
      pop.appendChild(pList);
    }

    // Footer
    const foot = document.createElement('div');
    foot.className = 'ct-ov-foot';
    const footLeft = document.createElement('span');
    if (Number(ov?.relay?.bypassedCount) > 0) {
      footLeft.className = 'ct-ov-warn';
      footLeft.textContent = `${ov.relay.bypassedCount} 路直连回退中`;
    } else if (Number(ov?.relay?.compressed) > 0) {
      footLeft.textContent = `压缩省流 ${formatBytesShort(ov.relay.savedBytes)} (${ov.relay.compressed}次)`;
    } else {
      footLeft.textContent = 'Magpie 今日账本';
    }
    const footRight = document.createElement('span');
    footRight.textContent = overviewLoading
      ? '刷新中…'
      : (ov?.updatedAt ? `更新于 ${formatClock(ov.updatedAt)}` : '点击刷新获取数据');
    foot.append(footLeft, footRight);
    pop.appendChild(foot);

    const br = btn.getBoundingClientRect();
    const pr = pop.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - pr.width - 8, br.right - pr.width));
    const top = Math.max(8, Math.round(br.bottom + 6));
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function renderTopOverview() {
    const existing = document.getElementById('codex-tools-topbar');
    if (state.enhance?.topOverview === false) {
      if (existing) existing.remove();
      closeOverviewPopover();
      return;
    }

    let btn = existing;
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'codex-tools-topbar';
      btn.setAttribute('aria-label', '今日 Codex 总览与中转站余额');
      btn.addEventListener('mousedown', ev => {
        ev.preventDefault();
        ev.stopPropagation();
      });
      btn.addEventListener('click', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        if (overviewOpen) {
          closeOverviewPopover();
          return;
        }
        closePopover();
        overviewOpen = true;
        btn.classList.add('ct-active');
        const stale = !state.overview || (Date.now() - (Number(state.overview.updatedAt) || 0)) > 8000;
        if (stale) overviewLoading = true;
        renderTopOverview();
        sendHost({ action: 'refresh_overview', force: stale });
      });
      document.body.appendChild(btn);
    }

    const { rightInset, barHeight, availWidth } = getTitlebarGeometry();
    btn.style.top = `${Math.max(3, Math.round((barHeight - 26) / 2))}px`;
    btn.style.right = `${rightInset + 10}px`;
    btn.classList.toggle('ct-active', overviewOpen);

    const ov = state.overview;
    const today = ov?.today;
    const nodes = [makeChartIcon(12)];
    if (today && Number(today.calls) > 0) {
      if (availWidth >= 740) {
        const tok = document.createElement('span');
        tok.className = 'ct-tb-val';
        tok.textContent = formatTokensShort(today.totalTokens, '');
        nodes.push(document.createTextNode('今日'), tok);
        if (today.cacheHitPct !== null && today.cacheHitPct !== undefined) {
          const sep = document.createElement('span');
          sep.className = 'ct-tb-sep';
          sep.textContent = '·';
          const cache = document.createElement('span');
          cache.className = 'ct-tb-val ' + (Number(today.cacheHitPct) >= 80 ? 'ct-tb-ok' : (Number(today.cacheHitPct) < 50 ? 'ct-tb-warn' : ''));
          cache.textContent = formatPercent(today.cacheHitPct);
          nodes.push(sep, document.createTextNode('缓存'), cache);
        }
        nodes.push(makeChevronIcon(overviewOpen));
      } else if (availWidth >= 540) {
        const tok = document.createElement('span');
        tok.className = 'ct-tb-val';
        tok.textContent = formatTokensShort(today.totalTokens, '');
        nodes.push(document.createTextNode('今日'), tok, makeChevronIcon(overviewOpen));
      } else {
        const tok = document.createElement('span');
        tok.className = 'ct-tb-val';
        tok.textContent = formatTokensShort(today.totalTokens, '');
        nodes.push(tok);
      }
    } else {
      nodes.push(document.createTextNode('今日总览'), makeChevronIcon(overviewOpen));
    }
    btn.replaceChildren(...nodes);

    if (overviewOpen) renderOverviewPopover();
    else document.getElementById('codex-tools-overview-pop')?.remove();
  }

  function makePopRow(label, value, dotColor = '') {
    const row = document.createElement('div');
    row.className = 'ct-pop-row';
    const left = document.createElement('span');
    left.className = 'ct-pop-label';
    if (dotColor) {
      const dot = document.createElement('span');
      dot.className = 'ct-dot';
      dot.style.background = dotColor;
      left.appendChild(dot);
    }
    const labelText = document.createElement('span');
    labelText.textContent = label;
    left.appendChild(labelText);
    const right = document.createElement('span');
    right.className = 'ct-pop-value';
    right.textContent = value;
    row.append(left, right);
    return row;
  }

  function renderPopover() {
    const existing = document.getElementById('codex-tools-popover');
    const stats = state.stats;
    if (!openPopover || !stats || !state.widget?.usage) {
      if (existing) existing.remove();
      return;
    }
    const anchorBtn = document.querySelector(`#codex-tools-usage .ct-seg[data-seg="${openPopover}"]`);
    if (!anchorBtn) {
      closePopover();
      return;
    }

    let pop = existing;
    if (!pop) {
      pop = document.createElement('div');
      pop.id = 'codex-tools-popover';
      pop.addEventListener('mousedown', ev => { ev.stopPropagation(); ev.preventDefault(); });
      document.body.appendChild(pop);
    }
    pop.replaceChildren();

    if (openPopover === 'tokens') {
      const head = document.createElement('div');
      head.className = 'ct-pop-head';
      const title = document.createElement('span');
      title.className = 'ct-pop-title';
      title.append(makeDatabaseIcon(), document.createTextNode('Token 用量'));
      const total = document.createElement('span');
      total.className = 'ct-pop-total';
      total.textContent = formatTokensExact(stats.totalTokens);
      head.append(title, total);
      pop.append(
        head,
        makePopRow('缓存命中', formatPercent(stats.cacheHitPct)),
        makePopRow('未缓存输入', formatTokensExact(stats.uncachedInputTokens)),
        makePopRow('缓存读取', formatTokensExact(stats.cachedReadTokens)),
        makePopRow('输出', formatTokensExact(stats.outputTokens)),
      );
    } else if (openPopover === 'context') {
      const head = document.createElement('div');
      head.className = 'ct-pop-head';
      head.style.borderBottom = '0';
      head.style.paddingBottom = '0';
      head.style.marginBottom = '2px';
      const title = document.createElement('span');
      title.className = 'ct-pop-title';
      title.textContent = `上下文已用 ${formatPercent(stats.contextPct)}`;
      const total = document.createElement('span');
      total.className = 'ct-pop-total';
      total.style.opacity = '0.78';
      const usedStr = `~${formatTokensShort(stats.contextUsedTokens, '')}`;
      const winStr = stats.contextWindowTokens > 0 ? ` / ${formatTokensShort(stats.contextWindowTokens, '')}` : '';
      total.textContent = usedStr + winStr;
      head.append(title, total);

      const sys = Math.max(0, Number(stats.systemTokens) || 0);
      const tls = Math.max(0, Number(stats.toolsTokens) || 0);
      const msg = Math.max(0, Number(stats.messagesTokens) || 0);
      const denom = Math.max(Number(stats.contextWindowTokens) || 0, sys + tls + msg, 1);

      const bar = document.createElement('div');
      bar.className = 'ct-pop-bar';
      for (const [val, color] of [[sys, '#94a3b8'], [tls, '#a78bfa'], [msg, '#3b82f6']]) {
        if (val <= 0) continue;
        const seg = document.createElement('div');
        seg.style.width = `${Math.max(1.2, (100 * val) / denom).toFixed(2)}%`;
        seg.style.background = color;
        bar.appendChild(seg);
      }
      pop.append(
        head,
        bar,
        makePopRow('系统提示词', `~${formatTokensShort(sys, '')}`, '#94a3b8'),
        makePopRow('工具定义', `~${formatTokensShort(tls, '')}`, '#a78bfa'),
        makePopRow('对话消息', `~${formatTokensShort(msg, '')}`, '#3b82f6'),
      );
      if (!stats.contextExact) {
        const note = document.createElement('div');
        note.className = 'ct-pop-note';
        note.textContent = '基于会话日志估算';
        pop.appendChild(note);
      }
    } else if (openPopover === 'stats') {
      const head = document.createElement('div');
      head.className = 'ct-pop-head';
      const title = document.createElement('span');
      title.className = 'ct-pop-title';
      title.append(makeGaugeIcon(), document.createTextNode('会话统计'));
      const total = document.createElement('span');
      total.className = 'ct-pop-total';
      total.textContent = `${stats.turns} 轮 ${stats.steps} 步`;
      head.append(title, total);
      const tps = Number(stats.speed) >= 0.5 ? `${Math.round(stats.speed)} tok/s` : '—';
      const ttft = Number(stats.avgTtftSec) > 0 ? `${Number(stats.avgTtftSec).toFixed(1)}秒` : '—';
      pop.append(
        head,
        makePopRow('模型用时', formatDurationZh(stats.modelTimeSec)),
        makePopRow('工具调用用时', formatDurationZh(stats.toolTimeSec)),
        makePopRow('首 token 平均（TTFT）', ttft),
        makePopRow('输出速度（TPS）', tps),
      );
    }

    const ar = anchorBtn.getBoundingClientRect();
    const pr = pop.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - pr.width - 8, ar.left + ar.width / 2 - pr.width / 2));
    const top = Math.max(8, ar.top - pr.height - 8);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function makeSegment(id, nodes) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ct-seg' + (openPopover === id ? ' ct-active' : '');
    btn.dataset.seg = id;
    btn.append(...nodes);
    btn.addEventListener('mousedown', ev => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    btn.addEventListener('click', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      closeOverviewPopover();
      openPopover = openPopover === id ? null : id;
      document.querySelectorAll('#codex-tools-usage .ct-seg').forEach(b => {
        b.classList.toggle('ct-active', b.dataset.seg === openPopover);
      });
      renderPopover();
    });
    return btn;
  }

  function renderUsageBar() {
    const existing = document.getElementById('codex-tools-usage');
    const w = state.widget || {};
    const stats = state.stats;
    if (!w.usage || !stats) {
      if (existing) existing.remove();
      closePopover();
      return;
    }
    const card = getComposerCard();
    if (!card || !card.parentElement) return;

    let bar = existing;
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'codex-tools-usage';
    }
    bar.replaceChildren();

    if (w.metrics && (stats.turns > 0 || stats.steps > 0)) {
      const nodes = [makeGaugeIcon(), document.createTextNode(`${stats.turns} 轮 ${stats.steps} 步`)];
      if (Number(stats.speed) >= 0.5) {
        const sep = document.createElement('span');
        sep.className = 'ct-sep';
        sep.textContent = '·';
        const val = document.createElement('span');
        val.className = 'ct-val';
        val.textContent = `${Math.round(stats.speed)} tok/s`;
        nodes.push(sep, val);
      }
      bar.appendChild(makeSegment('stats', nodes));
    }

    const tokVal = document.createElement('span');
    tokVal.className = 'ct-val';
    tokVal.textContent = formatTokensShort(stats.totalTokens, '');
    const tokNodes = [makeDatabaseIcon(), tokVal, document.createTextNode('tok')];
    if (w.cache) {
      const sep = document.createElement('span');
      sep.className = 'ct-sep';
      sep.textContent = '·';
      const cacheVal = document.createElement('span');
      cacheVal.className = 'ct-val';
      cacheVal.textContent = formatPercent(stats.cacheHitPct);
      tokNodes.push(sep, document.createTextNode('缓存命中'), cacheVal);
    }
    bar.appendChild(makeSegment('tokens', tokNodes));

    if (w.context) {
      const pct = Number(stats.contextPct);
      const pctEl = document.createElement('span');
      pctEl.className = 'ct-val' + (pct >= 85 ? ' ct-high' : pct >= 65 ? ' ct-warn' : '');
      pctEl.textContent = formatPercent(stats.contextPct);
      bar.appendChild(makeSegment('context', [makeProgressRing(stats.contextPct), pctEl]));
    }

    if (bar.parentElement !== card.parentElement || bar.previousElementSibling !== card) {
      card.parentElement.insertBefore(bar, card.nextSibling);
    }
    if (openPopover) renderPopover();
  }

  function isComposerRunning() {
    const card = getComposerCard();
    if (!card) return null;
    const buttons = card.querySelectorAll('button');
    for (const btn of buttons) {
      const aria = (btn.getAttribute('aria-label') || '').trim();
      if (/^(停止|Stop|Cancel|取消|中止)/i.test(aria)) return true;
    }
    return false;
  }

  function syncContext() {
    const title = getTitle();
    const running = isComposerRunning();
    const titleChanged = lastReportedTitle !== null && title !== lastReportedTitle;
    if (titleChanged) {
      state.activity = null;
      state.stats = null;
      closePopover();
    } else if (running === false && state.activity && state.activity.phase !== 'done') {
      state.activity = null;
    }
    if (title !== lastReportedTitle || running !== lastReportedRunning) {
      lastReportedTitle = title;
      lastReportedRunning = running;
      sendHost({ action: 'context', title, running });
    }
  }

  function refreshDom() {
    syncContext();
    tagDreamSkinParts();
    renderWallpaper();
    renderWelcomeBanner();
    renderRequestStatus();
    renderUsageBar();
    renderTopOverview();
  }

  function scheduleRefresh() {
    clearTimeout(timer);
    timer = setTimeout(refreshDom, 220);
  }

  function onGlobalMouseDown(ev) {
    if (openPopover) {
      const pop = document.getElementById('codex-tools-popover');
      const bar = document.getElementById('codex-tools-usage');
      if (!pop?.contains(ev.target) && !bar?.contains(ev.target)) closePopover();
    }
    if (overviewOpen) {
      const ovPop = document.getElementById('codex-tools-overview-pop');
      const topBtn = document.getElementById('codex-tools-topbar');
      if (!ovPop?.contains(ev.target) && !topBtn?.contains(ev.target)) closeOverviewPopover();
    }
  }

  function onGlobalKeyDown(ev) {
    if (ev.key === 'Escape' && (openPopover || overviewOpen)) {
      closePopover();
      closeOverviewPopover();
      return;
    }
    if (state.widget?.hotkey !== false && ev.ctrlKey && ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === 'u') {
      ev.preventDefault();
      sendHost({ action: 'toggle_usage' });
    }
  }

  function onGlobalResize() {
    if (openPopover) renderPopover();
    renderTopOverview();
  }

  window.__codexToolsUpdate = nextState => {
    if (nextState && typeof nextState === 'object') {
      state = {
        ...state,
        ...nextState,
        widget: nextState.widget ? { ...state.widget, ...nextState.widget } : state.widget,
        enhance: nextState.enhance ? { ...state.enhance, ...nextState.enhance } : state.enhance,
        assets: nextState.assets ? { ...state.assets, ...nextState.assets } : state.assets,
      };
    }
    applyTheme();
    refreshDom();
    maybeShowSplash();
  };

  window.__codexToolsActivity = nextActivity => {
    state.activity = nextActivity && typeof nextActivity === 'object' ? nextActivity : null;
    renderRequestStatus();
  };

  window.__codexToolsStats = nextStats => {
    state.stats = nextStats && typeof nextStats === 'object' ? nextStats : null;
    renderUsageBar();
  };

  window.__codexToolsOverview = nextOverview => {
    state.overview = nextOverview && typeof nextOverview === 'object' ? nextOverview : null;
    overviewLoading = false;
    renderTopOverview();
  };

  window.__codexToolsNotify = text => {
    clearTimeout(toastTimer);
    let toast = document.getElementById('codex-tools-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'codex-tools-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = String(text || '');
    toastTimer = setTimeout(() => { toast?.remove(); }, 3500);
  };

  window.__codexToolsTeardown = () => {
    clearTimeout(timer);
    clearTimeout(toastTimer);
    clearTimeout(splashTimer);
    if (activityTick) {
      clearInterval(activityTick);
      activityTick = null;
    }
    observer?.disconnect();
    document.removeEventListener('mousedown', onGlobalMouseDown, true);
    document.removeEventListener('keydown', onGlobalKeyDown, true);
    window.removeEventListener('resize', onGlobalResize);
    navigator.windowControlsOverlay?.removeEventListener?.('geometrychange', onGlobalResize);
    for (const id of [
      'codex-tools-theme',
      'codex-tools-dreamskin-css',
      'codex-tools-custom-css',
      'codex-tools-wallpaper',
      'codex-tools-wallpaper-scrim',
      'codex-tools-welcome',
      'codex-tools-splash',
      'codex-tools-status',
      'codex-tools-usage',
      'codex-tools-popover',
      'codex-tools-topbar',
      'codex-tools-overview-pop',
      'codex-tools-toast',
    ]) {
      document.getElementById(id)?.remove();
    }
    clearDsParts();
    cleanupLegacyArtifacts();
    window.__codexToolsInstalled = false;
  };

  cleanupLegacyArtifacts();
  applyTheme();
  refreshDom();
  maybeShowSplash();
  observer = new MutationObserver(mutations => {
    if (mutations.length && mutations.every(m => isCodexToolsNode(m.target))) return;
    scheduleRefresh();
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'aria-label'],
  });
  document.addEventListener('mousedown', onGlobalMouseDown, true);
  document.addEventListener('keydown', onGlobalKeyDown, true);
  window.addEventListener('resize', onGlobalResize);
  navigator.windowControlsOverlay?.addEventListener?.('geometrychange', onGlobalResize);
})();
