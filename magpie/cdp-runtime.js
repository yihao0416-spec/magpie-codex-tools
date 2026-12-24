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
    },
    assets: {
      wallpaperUrl: '',
      splashUrl: '',
    },
    activity: null,
    stats: null,
  };

  let observer;
  let timer;
  let activityTick;
  let toastTimer;
  let splashTimer;
  let openPopover = null; // 'stats' | 'tokens' | 'context' | null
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

  function isDarkTheme() {
    const theme = state.enhance?.theme;
    if (theme === 'soft-light') return false;
    if (theme === 'oled' || theme === 'warm' || theme === 'high-contrast') return true;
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
    const accent = /^#[0-9a-fA-F]{6}$/.test(e.accent || '') ? e.accent : '';
    const presetCss = THEMES[e.theme] || '';
    const hasWallpaper = Boolean(e.wallpaperEnabled && state.assets?.wallpaperUrl);
    const dark = isCodexThemeDark();
    const css = `
      ${accent ? `:root { --ct-accent: ${accent}; }` : ''}
      ${presetCss}
      ${hasWallpaper ? `
        #root { position: relative; z-index: 1; background: transparent !important; }
        body, main, [class*="app-shell"], [class*="bg-surface"] { background-color: transparent !important; }
        aside, nav, [class*="sidebar-foreground"], header {
          background-color: ${dark ? 'rgba(14,14,18,0.62)' : 'rgba(248,248,250,0.68)'} !important;
          backdrop-filter: blur(10px);
        }
        [class*="ComposerLayoutRoot"], [class*="ComposerSurface"] {
          backdrop-filter: blur(12px);
        }
      ` : ''}
      #codex-tools-wallpaper {
        position: fixed;
        inset: -24px;
        z-index: 0;
        pointer-events: none;
        background-size: cover;
        background-position: center;
        background-repeat: no-repeat;
        transition: opacity 0.25s ease;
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
    ensureStyle('codex-tools-custom-css', typeof e.customCss === 'string' ? e.customCss.slice(0, 8192) : '');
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
    const url = state.assets?.wallpaperUrl || '';
    const existing = document.getElementById('codex-tools-wallpaper');
    if (!e.wallpaperEnabled || !url) {
      if (existing) existing.remove();
      return;
    }
    let layer = existing;
    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'codex-tools-wallpaper';
      document.body.prepend(layer);
    }
    const opacity = Math.max(0.05, Math.min(0.85, Number(e.wallpaperOpacity) || 0.26));
    const blur = Math.max(0, Math.min(24, Number(e.wallpaperBlur) || 0));
    layer.style.backgroundImage = `url("${url.replace(/"/g, '%22')}")`;
    layer.style.opacity = String(opacity);
    layer.style.filter = blur > 0 ? `blur(${blur}px)` : 'none';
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
    if (bar.parentElement !== composerCard.parentElement || bar.nextElementSibling !== composerCard) {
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
    renderWallpaper();
    renderWelcomeBanner();
    renderRequestStatus();
    renderUsageBar();
  }

  function scheduleRefresh() {
    clearTimeout(timer);
    timer = setTimeout(refreshDom, 220);
  }

  function onGlobalMouseDown(ev) {
    if (!openPopover) return;
    const pop = document.getElementById('codex-tools-popover');
    const bar = document.getElementById('codex-tools-usage');
    if (pop?.contains(ev.target) || bar?.contains(ev.target)) return;
    closePopover();
  }

  function onGlobalKeyDown(ev) {
    if (ev.key === 'Escape' && openPopover) {
      closePopover();
      return;
    }
    if (state.widget?.hotkey !== false && ev.ctrlKey && ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === 'u') {
      ev.preventDefault();
      sendHost({ action: 'toggle_usage' });
    }
  }

  function onGlobalResize() {
    if (openPopover) renderPopover();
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
    for (const id of [
      'codex-tools-theme',
      'codex-tools-custom-css',
      'codex-tools-wallpaper',
      'codex-tools-welcome',
      'codex-tools-splash',
      'codex-tools-status',
      'codex-tools-usage',
      'codex-tools-popover',
      'codex-tools-toast',
    ]) {
      document.getElementById(id)?.remove();
    }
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
})();
