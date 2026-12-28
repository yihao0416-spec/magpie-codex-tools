(() => {
  const el = id => document.getElementById(id);
  const theme = new URLSearchParams(location.search).get('theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  const token = document.querySelector('meta[name="magpie-page-token"]').content;

  const tabButtons = [...document.querySelectorAll('[role=tab]')];
  const tabPanels = [...document.querySelectorAll('[role=tabpanel]')];
  const widgetSwitchIds = ['usage', 'metrics', 'cache', 'context', 'hotkey'];
  const widgetSwitches = widgetSwitchIds.map(id => el(id));
  const providersBox = el('providers');

  let activeTab = 'widget';
  let currentConfig;
  let saving = false;
  let revision = 0;
  let refreshing = false;
  let toastTimer;

  // Lazy-loaded tab flags
  let enhanceLoaded = false;
  let localThemesLoaded = false;
  let marketLoaded = false;
  let shortcutLoaded = false;
  let projectsLoaded = false;
  let sessionsLoaded = false;
  let cleanupLoaded = false;

  // Enhance workbench state (D1-D6)
  let activeSubtab = 'workbench';
  let workbenchDirty = false;
  let workbenchPresets = [];
  let workbenchDraft = null;
  let currentWallpaperUrl = '';
  let localThemesData = { themes: [], activeThemeId: '', skinPaused: false };
  let marketSort = 'popular';
  let marketQuery = '';
  let marketOffset = 0;
  let marketTotal = 0;
  let marketTimer = 0;
  const confirmDeleteThemes = new Set();

  // Tab states
  let projectsData = { projects: [] };
  let activeProjectCwd = '';
  let sessionsData = { sessions: [], trash: [], codexRunning: false };
  let sessionFilter = 'all';
  let sessionSearch = '';
  const selectedSessions = new Set();
  const selectedTrash = new Set();
  let cleanupData = null;
  const selectedCleanup = new Set();

  function formatBytes(n) {
    const val = Math.max(0, Number(n) || 0);
    if (val < 1024) return val + ' B';
    if (val < 1048576) return (val / 1024).toFixed(1) + ' KiB';
    if (val < 1073741824) return (val / 1048576).toFixed(2) + ' MiB';
    return (val / 1073741824).toFixed(2) + ' GiB';
  }

  function formatTokens(n) {
    const val = Number(n) || 0;
    if (val >= 1e9) return (val / 1e9).toFixed(2) + 'B';
    if (val >= 1e6) return (val / 1e6).toFixed(2) + 'M';
    if (val >= 1e3) return (val / 1e3).toFixed(1) + 'K';
    return String(val);
  }

  function relativeTime(ms) {
    if (!ms) return '';
    const diff = Date.now() - ms;
    if (diff < 60_000) return '刚刚';
    if (diff < 3_600_000) return Math.floor(diff / 60_000) + ' 分钟前';
    if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + ' 小时前';
    if (diff < 2_592_000_000) return Math.floor(diff / 86_400_000) + ' 天前';
    return new Date(ms).toLocaleDateString('zh-CN');
  }

  function setStatusChip(text, mode = '') {
    const chip = el('status-chip');
    chip.textContent = text;
    chip.className = 'status-chip' + (mode ? ' ' + mode : '');
  }

  function showError(text) {
    el('error').textContent = text || '';
  }

  function showToast(text, actionLabel, onAction) {
    clearTimeout(toastTimer);
    const toast = el('toast');
    const actionBtn = el('toast-action');
    el('toast-text').textContent = text;
    if (actionLabel && onAction) {
      actionBtn.textContent = actionLabel;
      actionBtn.hidden = false;
      actionBtn.onclick = () => {
        toast.hidden = true;
        clearTimeout(toastTimer);
        onAction();
      };
    } else {
      actionBtn.hidden = true;
      actionBtn.onclick = null;
    }
    toast.hidden = false;
    toastTimer = setTimeout(() => { toast.hidden = true; }, actionLabel ? 7500 : 3200);
  }

  async function api(path, { method = 'GET', body, timeout = 15000 } = {}) {
    const response = await fetch(path, {
      method,
      headers: {
        'X-Magpie-Codex-Tools': token,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
    if (response.status === 403) {
      const fresh = new URL(location.href);
      fresh.searchParams.set('reload', Date.now());
      location.replace(fresh.href);
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '操作未能生效，请重试。');
    return data;
  }

  function switchSubtab(name) {
    activeSubtab = name;
    document.querySelectorAll('.enhance-subnav button').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.subtab === name));
    });
    document.querySelectorAll('[data-subpanel]').forEach(panel => {
      panel.hidden = panel.dataset.subpanel !== name;
    });
    if (name === 'local' && !localThemesLoaded) loadLocalThemes();
    if (name === 'market' && !marketLoaded) loadMarket(0);
    if (name === 'startup' && !shortcutLoaded) loadShortcutStatus();
  }

  function switchTab(name) {
    activeTab = name;
    for (const btn of tabButtons) btn.setAttribute('aria-selected', String(btn.dataset.tab === name));
    for (const panel of tabPanels) panel.hidden = panel.id !== 'panel-' + name;
    if (name === 'enhance' && !enhanceLoaded) {
      enhanceLoaded = true;
      loadLauncher();
      loadAssets();
      loadLocalThemes();
    }
    if (name === 'projects' && !projectsLoaded) loadProjects();
    if (name === 'sessions' && !sessionsLoaded) loadSessions();
    if (name === 'cleanup' && !cleanupLoaded) loadCleanup();
  }

  document.querySelectorAll('.enhance-subnav button').forEach(btn => {
    btn.addEventListener('click', () => switchSubtab(btn.dataset.subtab));
  });

  tabButtons.forEach(btn => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));

  /* ---------- Config / Widget / Compression ---------- */
  function allConfigControls() {
    return [...widgetSwitches, ...providersBox.querySelectorAll('input[role=switch]')];
  }

  function routeSubtitle(route) {
    if (!route.supported && !route.attached) return { text: route.reason || '当前配置不支持压缩', warn: false };
    if (route.enabled && route.active) {
      if (route.plain) return { text: '上游不支持 Zstd，已自动回退到普通 JSON', warn: false };
      const parts = [];
      if (route.stats?.compressed > 0 && route.stats.originalBytes > 0) {
        const pct = Math.round(100 * route.stats.savedBytes / route.stats.originalBytes);
        parts.push('累计压缩 ' + route.stats.compressed + ' 次 · 省流 ' + formatBytes(route.stats.savedBytes) + ' (' + pct + '%)');
      }
      if (route.last) {
        const last = route.last.encoding === 'zstd'
          ? '最近 ' + formatBytes(route.last.original) + ' → ' + formatBytes(route.last.sent)
          : '最近普通请求体';
        parts.push(last + ' · HTTP ' + route.last.status);
      }
      return { text: parts.join(' · ') || '已开启 · 等待 Responses 请求', warn: false };
    }
    if (route.enabled && route.bypassed) {
      const sec = Math.max(1, Math.ceil((Number(route.bypassed.nextProbeAt) - Date.now()) / 1000));
      return {
        text: `${route.bypassed.reason || '检测到连接异常'}，已自动切回直连 · 约 ${sec}s 后尝试重新接入`,
        warn: true,
      };
    }
    if (route.enabled && !route.active) return { text: '线路未接入，请重新切换', warn: true };
    if (route.attached) return { text: '待恢复原地址，请重新切换', warn: true };
    return { text: '未开启', warn: false };
  }

  function renderProviders(routes, summary) {
    el('sum-enabled').textContent = String(summary?.enabledCount ?? routes.filter(r => r.enabled).length);
    el('sum-requests').textContent = String(summary?.compressed ?? 0);
    el('sum-saved').textContent = formatBytes(summary?.savedBytes ?? 0);

    const fragment = document.createDocumentFragment();
    if (!Array.isArray(routes) || !routes.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-row';
      empty.textContent = '未找到支持 Responses 接口的供应商';
      fragment.appendChild(empty);
      providersBox.replaceChildren(fragment);
      return;
    }

    for (const route of routes) {
      const row = document.createElement('label');
      row.className = 'row' + (!route.supported && !route.attached ? ' provider-unsupported' : '');
      const info = document.createElement('span');
      info.className = 'row-copy';
      const title = document.createElement('strong');
      title.textContent = route.name || route.id;
      if (route.name && route.name !== route.id) {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = route.id;
        title.appendChild(tag);
      }
      const sub = document.createElement('small');
      const detail = routeSubtitle(route);
      sub.textContent = detail.text;
      if (detail.warn) sub.className = 'warning';
      info.append(title, sub);

      const input = document.createElement('input');
      input.type = 'checkbox';
      input.setAttribute('role', 'switch');
      input.setAttribute('aria-label', (route.name || route.id) + ' 上传压缩');
      input.dataset.provider = route.id;
      input.checked = Boolean(route.enabled || route.attached);
      input.disabled = saving || (!route.supported && !route.attached);
      input.addEventListener('change', () => syncConfig({ key: 'provider', id: route.id, value: input.checked }));

      row.append(info, input);
      fragment.appendChild(row);
    }
    providersBox.replaceChildren(fragment);
  }

  const DEFAULT_AP = {
    shell: 'auto',
    overlayColor: '#000000',
    overlayOpacity: 45,
    textColor: '',
    mutedColor: '',
    composerColor: '#0d1524',
    menuColor: '#0d1524',
    accentColor: '',
    caretColor: '',
    composerBlur: 14,
    menuBlur: 14,
    menuTransparency: 45,
    borderOpacity: 35,
    imageFocusX: 50,
    imageFocusY: 50,
    imageZoom: 100,
    safeArea: 'none',
    surfaceTransparency: { sidebar: 75, message: 100, messageFocused: 92, composer: 45, composerFocused: 35 },
  };

  function cloneAppearance(ap) {
    const src = ap && typeof ap === 'object' ? ap : DEFAULT_AP;
    const st = src.surfaceTransparency && typeof src.surfaceTransparency === 'object' ? src.surfaceTransparency : DEFAULT_AP.surfaceTransparency;
    return {
      ...DEFAULT_AP,
      ...src,
      surfaceTransparency: { ...DEFAULT_AP.surfaceTransparency, ...st },
    };
  }

  function hexToRgbTriplet(hex, fallback = '13 21 36') {
    const m = /^#([0-9a-fA-F]{6})$/.exec(String(hex || '').trim());
    if (!m) return fallback;
    const n = parseInt(m[1], 16);
    return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`;
  }

  function trAlpha(val, fallback = 45) {
    const n = Number(val);
    return (1 - Math.min(100, Math.max(0, Number.isFinite(n) ? n : fallback)) / 100).toFixed(3);
  }

  function draftFromEnhance(enhance) {
    return {
      theme: enhance?.theme || 'default',
      accent: enhance?.accent || '',
      customCss: enhance?.customCss || '',
      wallpaperEnabled: enhance?.wallpaperEnabled === true,
      wallpaperOpacity: Number(enhance?.wallpaperOpacity) || 0.26,
      wallpaperBlur: Math.round(Number(enhance?.wallpaperBlur) ?? 4),
      appearancePreset: enhance?.appearancePreset || '',
      appearance: cloneAppearance(enhance?.appearance),
    };
  }

  function setWorkbenchDirty(dirty) {
    workbenchDirty = Boolean(dirty);
    const st = el('workbench-draft-status');
    const rev = el('workbench-revert');
    if (st) {
      st.textContent = workbenchDirty ? '有未保存的草稿更改（点击「保存并应用」写入 Codex）' : '已与当前配置同步';
      st.style.color = workbenchDirty ? 'var(--warn)' : '';
    }
    if (rev) rev.disabled = !workbenchDirty;
  }

  function renderPresetChips() {
    const box = el('appearance-presets');
    if (!box) return;
    const frag = document.createDocumentFragment();
    for (const p of workbenchPresets) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'preset-chip' + (workbenchDraft?.appearancePreset === p.id ? ' active' : '');
      const title = document.createElement('strong');
      const dot = document.createElement('span');
      dot.className = 'preset-dot';
      dot.style.background = p.accentColor || '#67dce7';
      title.append(dot, document.createTextNode(p.label));
      const desc = document.createElement('small');
      desc.textContent = p.description || '';
      btn.append(title, desc);
      btn.addEventListener('click', () => {
        if (!workbenchDraft) return;
        const base = workbenchDraft.appearance;
        workbenchDraft.appearancePreset = p.id;
        workbenchDraft.appearance = cloneAppearance({
          ...base,
          shell: p.shell,
          overlayColor: p.overlayColor,
          overlayOpacity: p.overlayOpacity,
          textColor: p.textColor,
          mutedColor: p.mutedColor,
          accentColor: p.accentColor,
          caretColor: p.caretColor,
          borderOpacity: p.borderOpacity,
          composerColor: p.composerColor,
          menuColor: p.menuColor,
          composerBlur: p.composerBlur,
          menuBlur: p.menuBlur,
          menuTransparency: p.menuTransparency,
          surfaceTransparency: { ...p.surfaceTransparency },
        });
        syncDraftToInputs();
        setWorkbenchDirty(true);
        renderLivePreview();
        renderPresetChips();
      });
      frag.appendChild(btn);
    }
    box.replaceChildren(frag);
  }

  function syncDraftToInputs() {
    if (!workbenchDraft) return;
    const ap = workbenchDraft.appearance;
    const st = ap.surfaceTransparency;
    el('enhance-theme').value = workbenchDraft.theme || 'default';
    el('enhance-accent').value = workbenchDraft.accent || '';
    if (/^#[0-9a-fA-F]{6}$/.test(workbenchDraft.accent || '')) el('enhance-accent-pick').value = workbenchDraft.accent;
    el('enhance-css').value = workbenchDraft.customCss || '';
    el('enhance-wallpaperEnabled').checked = workbenchDraft.wallpaperEnabled === true;

    const opPct = Math.round((Number(workbenchDraft.wallpaperOpacity) || 0.26) * 100);
    el('enhance-wallpaperOpacity').value = String(opPct);
    el('wallpaper-opacity-val').textContent = opPct + '%';
    const blurPx = Math.round(Number(workbenchDraft.wallpaperBlur) ?? 4);
    el('enhance-wallpaperBlur').value = String(blurPx);
    el('wallpaper-blur-val').textContent = blurPx + ' px';

    const sliderPairs = [
      ['ap-overlayOpacity', ap.overlayOpacity, '%'],
      ['ap-imageFocusX', ap.imageFocusX, '%'],
      ['ap-imageFocusY', ap.imageFocusY, '%'],
      ['ap-imageZoom', ap.imageZoom, '%'],
      ['ap-composerBlur', ap.composerBlur, ' px'],
      ['ap-menuBlur', ap.menuBlur, ' px'],
      ['ap-menuTransparency', ap.menuTransparency, '%'],
      ['ap-borderOpacity', ap.borderOpacity, '%'],
      ['ap-sidebar', st.sidebar, '%'],
      ['ap-message', st.message, '%'],
      ['ap-messageFocused', st.messageFocused, '%'],
      ['ap-composer', st.composer, '%'],
      ['ap-composerFocused', st.composerFocused, '%'],
    ];
    for (const [id, val, unit] of sliderPairs) {
      el(id).value = String(val);
      el(id + '-val').textContent = val + unit;
    }
    el('ap-safeArea').value = ap.safeArea || 'none';
    el('ap-shell').value = ap.shell || 'auto';

    for (const key of ['overlayColor', 'textColor', 'mutedColor', 'composerColor', 'menuColor', 'caretColor']) {
      const val = ap[key] || '';
      el('ap-' + key).value = val;
      if (/^#[0-9a-fA-F]{6}$/.test(val)) el('ap-' + key + '-pick').value = val;
    }
  }

  function renderLivePreview() {
    if (!workbenchDraft) return;
    const ap = workbenchDraft.appearance;
    const st = ap.surfaceTransparency;
    const activeId = currentConfig?.enhance?.activeThemeId || '';
    const hasThemeBg = Boolean(activeId && !currentConfig?.enhance?.skinPaused);
    const bgUrl = hasThemeBg
      ? `api/themes/local/${encodeURIComponent(activeId)}/cover?token=${encodeURIComponent(token)}`
      : (workbenchDraft.wallpaperEnabled && currentWallpaperUrl ? currentWallpaperUrl : '');

    const bg = el('ds-pv-bg');
    const scrim = el('ds-pv-scrim');
    const frame = el('ds-preview-frame');
    if (!bg || !scrim || !frame) return;
    const isLight = ap.shell === 'light';
    frame.style.color = ap.textColor || (isLight ? '#18181b' : '#f4f4f8');
    if (bgUrl) {
      bg.style.backgroundImage = `url("${bgUrl.replace(/"/g, '%22')}")`;
      bg.style.opacity = hasThemeBg ? '1' : String(workbenchDraft.wallpaperOpacity);
    } else {
      bg.style.backgroundImage = isLight
        ? 'linear-gradient(135deg, #e8edf5 0%, #f1e8f2 55%, #e5f2f0 100%)'
        : 'linear-gradient(135deg, #1b2845 0%, #274060 45%, #3d2c5e 100%)';
      bg.style.opacity = '1';
    }
    bg.style.backgroundPosition = `${ap.imageFocusX}% ${ap.imageFocusY}%`;
    bg.style.transformOrigin = `${ap.imageFocusX}% ${ap.imageFocusY}%`;
    bg.style.transform = `scale(${(ap.imageZoom / 100).toFixed(2)})`;
    bg.style.filter = workbenchDraft.wallpaperBlur > 0 ? `blur(${Math.min(12, workbenchDraft.wallpaperBlur)}px)` : 'none';

    const ovRgb = hexToRgbTriplet(ap.overlayColor, isLight ? '255 255 255' : '0 0 0');
    const ovAlpha = (ap.overlayOpacity / 100).toFixed(3);
    if (ap.safeArea === 'left') {
      scrim.style.background = `linear-gradient(90deg, rgb(${ovRgb} / 0.58) 0%, rgb(${ovRgb} / 0.22) 52%, transparent 100%), rgb(${ovRgb} / ${ovAlpha})`;
    } else if (ap.safeArea === 'right') {
      scrim.style.background = `linear-gradient(270deg, rgb(${ovRgb} / 0.58) 0%, rgb(${ovRgb} / 0.22) 52%, transparent 100%), rgb(${ovRgb} / ${ovAlpha})`;
    } else {
      scrim.style.background = `rgb(${ovRgb} / ${ovAlpha})`;
    }

    const borderAlpha = (ap.borderOpacity / 100).toFixed(3);
    const borderCol = isLight ? `rgba(0,0,0,${borderAlpha})` : `rgba(255,255,255,${borderAlpha})`;
    const compRgb = hexToRgbTriplet(ap.composerColor, isLight ? '248 249 252' : '13 21 36');
    const menuRgb = hexToRgbTriplet(ap.menuColor, isLight ? '255 255 255' : '13 21 36');

    el('ds-pv-sidebar').style.background = `rgb(${ovRgb} / ${trAlpha(st.sidebar, 75)})`;
    el('ds-pv-sidebar').style.borderRightColor = borderCol;
    el('ds-pv-header').style.borderBottomColor = borderCol;
    el('ds-pv-msg').style.background = st.message >= 100 ? 'transparent' : `rgb(${compRgb} / ${trAlpha(st.message, 100)})`;
    el('ds-pv-msg').style.borderColor = st.message >= 100 ? 'transparent' : borderCol;
    el('ds-pv-msg-focused').style.background = st.messageFocused >= 100 ? 'transparent' : `rgb(${compRgb} / ${trAlpha(st.messageFocused, 92)})`;
    el('ds-pv-msg-focused').style.borderColor = borderCol;

    const comp = el('ds-pv-composer');
    comp.style.background = `rgb(${compRgb} / ${trAlpha(st.composer, 45)})`;
    comp.style.backdropFilter = `blur(${Math.min(20, ap.composerBlur)}px)`;
    comp.style.borderColor = borderCol;

    const menu = el('ds-pv-menu');
    menu.style.background = `rgb(${menuRgb} / ${trAlpha(ap.menuTransparency, 45)})`;
    menu.style.backdropFilter = `blur(${Math.min(20, ap.menuBlur)}px)`;
    menu.style.borderColor = borderCol;

    const accent = ap.accentColor || workbenchDraft.accent || '#67dce7';
    el('ds-pv-caret').style.background = ap.caretColor || accent;
    el('ds-pv-send').style.background = accent;
  }

  function renderPauseButtons(paused) {
    const label = paused ? '恢复皮肤' : '恢复官方外观';
    for (const id of ['skin-pause-toggle', 'local-pause-toggle']) {
      const btn = el(id);
      if (btn) btn.textContent = label;
    }
  }

  function renderEnhanceFields(enhance) {
    if (!enhance) return;
    el('enhance-requestStatus').checked = enhance.requestStatus !== false;
    el('enhance-topOverview').checked = enhance.topOverview !== false;
    el('enhance-welcomeEnabled').checked = enhance.welcomeEnabled === true;
    el('enhance-splashEnabled').checked = enhance.splashEnabled === true;
    el('enhance-welcomeTitle').value = enhance.welcomeTitle || '';
    el('enhance-welcomeSubtitle').value = enhance.welcomeSubtitle || '';
    const durMs = Math.round(Number(enhance.splashDurationMs) || 1200);
    el('enhance-splashDurationMs').value = String(durMs);
    el('splash-duration-val').textContent = (durMs / 1000).toFixed(1) + ' s';
    renderPauseButtons(enhance.skinPaused === true);

    if (!workbenchDirty) {
      workbenchDraft = draftFromEnhance(enhance);
      syncDraftToInputs();
      renderPresetChips();
      renderLivePreview();
      setWorkbenchDirty(false);
    }
  }

  function renderAssets(data) {
    const wpUrl = data?.wallpaperUrl || '';
    currentWallpaperUrl = wpUrl;
    el('wallpaper-preview').src = wpUrl;
    el('wallpaper-preview').hidden = !wpUrl;
    el('wallpaper-empty').hidden = Boolean(wpUrl);
    el('wallpaper-clear').hidden = !wpUrl;

    const spUrl = data?.splashUrl || '';
    el('splash-preview').src = spUrl;
    el('splash-preview').hidden = !spUrl;
    el('splash-empty').hidden = Boolean(spUrl);
    el('splash-clear').hidden = !spUrl;
    renderLivePreview();
  }

  async function loadAssets() {
    try { renderAssets(await api('api/assets')); }
    catch (err) { showError(err.message); }
  }

  function renderConfig(data) {
    currentConfig = data;
    for (const input of widgetSwitches) {
      input.checked = Boolean(data[input.id]);
      input.disabled = saving;
    }
    el('details').hidden = !data.usage;
    renderProviders(data.routes || [], data.summary);
    if (!saving) renderEnhanceFields(data.enhance);

    const transportEl = el('transport');
    transportEl.textContent = data.warnings?.compression || '';
    transportEl.classList.toggle('warning', Boolean(data.warnings?.compression));

    const statusMap = {
      off: '已关闭',
      waiting: '打开并连接 Codex 后自动显示',
      visible: '已原生渲染在 Codex 页面中',
      session: '正在等待可识别的会话和用量数据',
      space: '窗口空间不足，请加宽 Codex 窗口',
      unavailable: '暂时无法读取 Codex 会话，正在重试',
      failed: '用量组件未连接，请检查启动与注入状态',
    };
    const widgetEl = el('widget');
    widgetEl.textContent = data.warnings?.usage || (data.usage ? statusMap[data.widget] || '' : '');
    widgetEl.classList.toggle('warning', Boolean(data.warnings?.usage || data.widget === 'failed'));

    if (data.warnings?.usage || data.warnings?.compression) setStatusChip('存在警告', 'err');
    else if (data.widget === 'visible' || data.running) setStatusChip('运行中', 'live');
    else setStatusChip('已就绪', '');
  }

  async function syncConfig(change) {
    if (saving || (!change && refreshing)) return;
    if (!change) refreshing = true;
    const start = ++revision;
    saving = Boolean(change);
    if (change) {
      allConfigControls().forEach(c => { c.disabled = true; });
      setStatusChip('正在应用…', 'busy');
      showError('');
    }
    try {
      const result = await api('api/config', {
        method: change ? 'PUT' : 'GET',
        body: change,
        timeout: change ? 125000 : 10000,
      });
      if (start !== revision) return;
      saving = false;
      renderConfig(result);
      showError('');
    } catch (error) {
      if (start !== revision) return;
      saving = false;
      if (currentConfig) renderConfig(currentConfig);
      setStatusChip('连接中断', 'err');
      showError(error instanceof TypeError ? '服务连接中断，正在重连…' : error.message);
    } finally {
      if (!change) refreshing = false;
      if (start === revision) {
        saving = false;
        allConfigControls().forEach(c => {
          if (c.dataset?.provider) {
            const route = currentConfig?.routes?.find(r => r.id === c.dataset.provider);
            c.disabled = !currentConfig || (!route?.supported && !route?.attached);
          } else {
            c.disabled = !currentConfig;
          }
        });
      }
    }
  }

  widgetSwitches.forEach(input => input.addEventListener('change', () => syncConfig({ key: input.id, value: input.checked })));

  el('compression-rebind').addEventListener('click', async () => {
    if (saving) return;
    const btn = el('compression-rebind');
    btn.disabled = true;
    setStatusChip('正在重新接入…', 'busy');
    showError('');
    try {
      const res = await api('api/compression/rebind', { method: 'POST', timeout: 60000 });
      renderConfig(res);
      showToast('已重置故障粘滞状态并接入本地压缩端口');
    } catch (err) {
      showError(err.message);
      setStatusChip('操作失败', 'err');
    } finally {
      btn.disabled = false;
    }
  });

  el('compression-reset-stats').addEventListener('click', async () => {
    const btn = el('compression-reset-stats');
    btn.disabled = true;
    try {
      renderConfig(await api('api/compression/reset-stats', { method: 'POST' }));
      showToast('已清零压缩统计');
    } catch (err) {
      showError(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  /* ---------- Launcher & B5 & B4 & B1 ---------- */
  let defaultNeedsRestart = false;
  let defaultConnected = false;
  let launcherStarting = false;

  function renderLauncher(data) {
    const meta = el('launch-meta');
    const launchBtn = el('launch-default');
    const def = (data.instances || []).find(i => i.id === 'default');
    const cdpActive = Boolean(def?.connected || def?.cdpReady);
    defaultNeedsRestart = false;
    defaultConnected = Boolean(def?.connected);
    launchBtn.disabled = !cdpActive && !data.available;
    if (def?.connected) {
      meta.textContent = '主实例已注入（端口 ' + def.port + '），点击可刷新注入状态。';
      launchBtn.textContent = '刷新注入';
    } else if (def?.cdpReady) {
      meta.textContent = '检测到调试端口 ' + def.port + ' 已开启，点击可重新连接注入。';
      launchBtn.textContent = '连接并注入';
    } else if (!data.available) {
      meta.textContent = data.launchUnavailableReason || '未检测到 Codex 桌面版。';
      launchBtn.textContent = '一键启动 Codex';
    } else if (data.normalRunning) {
      defaultNeedsRestart = true;
      meta.textContent = '检测到普通模式 Codex。插件不会自动重启它；点击此按钮才会关闭普通实例，再以增强模式重新打开。';
      launchBtn.textContent = '重启并注入';
    } else {
      meta.textContent = '点击后会以增强模式启动 Codex；请避免同时再从系统入口打开一份，以免出现两个独立窗口。';
      launchBtn.textContent = '立即启动 Codex';
    }
    if (cdpActive && data.normalRunning) {
      meta.textContent += ' 同时检测到普通模式 Codex：两个窗口使用不同配置，请关闭不需要的一个。';
    }

    const box = el('instances-list');
    const frag = document.createDocumentFragment();
    for (const inst of (data.instances || [])) {
      const row = document.createElement('div');
      row.className = 'row';
      row.style.cursor = 'default';
      const copy = document.createElement('span');
      copy.className = 'row-copy';
      const title = document.createElement('strong');
      title.textContent = inst.name;
      const badge = document.createElement('span');
      badge.className = 'badge ' + (inst.connected ? 'badge-safe' : inst.running ? 'badge-normal' : 'tag');
      badge.textContent = inst.connected ? '已注入' : inst.running ? '运行中' : '未启动';
      title.appendChild(badge);
      const sub = document.createElement('small');
      const parts = ['端口 ' + inst.port];
      if (inst.model) parts.push('模型 ' + inst.model);
      if (inst.builtin) parts.push('默认配置');
      else parts.push('独立隔离目录');
      sub.textContent = parts.join(' · ');
      copy.append(title, sub);

      const actions = document.createElement('span');
      actions.className = 'session-actions';
      const startBtn = document.createElement('button');
      startBtn.type = 'button';
      startBtn.className = 'btn btn-ghost';
      startBtn.textContent = inst.connected ? '刷新注入' : '启动';
      startBtn.disabled = !data.available && !inst.connected && !inst.cdpReady;
      startBtn.addEventListener('click', () => startInstance(inst.id));
      actions.appendChild(startBtn);
      if (inst.running) {
        const stopBtn = document.createElement('button');
        stopBtn.type = 'button';
        stopBtn.className = 'btn btn-ghost';
        stopBtn.textContent = '断开';
        stopBtn.addEventListener('click', async () => {
          try { renderLauncher(await api('api/launcher/stop', { method: 'POST', body: { id: inst.id } })); }
          catch (err) { showError(err.message); }
        });
        actions.appendChild(stopBtn);
      }
      if (!inst.builtin) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-ghost danger-text';
        delBtn.textContent = '删除';
        delBtn.addEventListener('click', async () => {
          try { renderLauncher(await api('api/launcher/instances/delete', { method: 'POST', body: { id: inst.id } })); }
          catch (err) { showError(err.message); }
        });
        actions.appendChild(delBtn);
      }
      row.append(copy, actions);
      frag.appendChild(row);
    }
    box.replaceChildren(frag);
  }

  async function loadLauncher() {
    try { renderLauncher(await api('api/launcher')); }
    catch (err) { showError(err.message); }
  }

  async function startInstance(id, { restart = false } = {}) {
    if (launcherStarting) return;
    launcherStarting = true;
    showError('');
    setStatusChip('启动中…', 'busy');
    try {
      const res = await api('api/launcher/start', { method: 'POST', body: { id, restart }, timeout: 28000 });
      renderLauncher(res);
      const msg = res.refreshed
        ? '已刷新注入到 Codex 窗口'
        : (res.attached ? '已启动并完成 CDP 注入' : '已启动 Codex，等待窗口就绪');
      showToast(msg);
      setStatusChip(res.attached ? '运行中' : '已就绪', res.attached ? 'live' : '');
    } catch (err) {
      showError(err.message);
      setStatusChip('启动失败', 'err');
    } finally {
      launcherStarting = false;
    }
  }

  el('launch-default').addEventListener('click', () => startInstance('default', { restart: defaultNeedsRestart }));
  el('launcher-refresh').addEventListener('click', () => { loadLauncher(); });

  async function saveEnhancePatch(patch, toastText) {
    try {
      const res = await api('api/enhance', { method: 'PUT', body: patch });
      renderConfig(res);
      if (activeTab === 'enhance') loadLauncher();
      if (toastText) showToast(toastText);
    } catch (err) { showError(err.message); }
  }

  function enhanceSavedToast(connectedText) {
    return defaultConnected
      ? connectedText
      : '已保存，当前 Codex 尚未注入，请先点上方「重启并注入」或「立即启动 Codex」';
  }

  for (const key of ['requestStatus', 'topOverview', 'welcomeEnabled', 'splashEnabled']) {
    el('enhance-' + key).addEventListener('change', e => {
      saveEnhancePatch({ [key]: e.target.checked }, enhanceSavedToast('已保存并热更新'));
    });
  }
  el('enhance-wallpaperEnabled').addEventListener('change', e => {
    if (workbenchDraft) { workbenchDraft.wallpaperEnabled = e.target.checked; setWorkbenchDirty(true); renderLivePreview(); }
  });
  el('enhance-wallpaperOpacity').addEventListener('input', e => {
    el('wallpaper-opacity-val').textContent = e.target.value + '%';
    if (workbenchDraft) { workbenchDraft.wallpaperOpacity = Number(e.target.value) / 100; setWorkbenchDirty(true); renderLivePreview(); }
  });
  el('enhance-wallpaperBlur').addEventListener('input', e => {
    el('wallpaper-blur-val').textContent = e.target.value + ' px';
    if (workbenchDraft) { workbenchDraft.wallpaperBlur = Number(e.target.value); setWorkbenchDirty(true); renderLivePreview(); }
  });

  // Wire D3 appearance sliders
  const apSliderMap = [
    ['ap-overlayOpacity', v => { workbenchDraft.appearance.overlayOpacity = v; }, '%'],
    ['ap-imageFocusX', v => { workbenchDraft.appearance.imageFocusX = v; }, '%'],
    ['ap-imageFocusY', v => { workbenchDraft.appearance.imageFocusY = v; }, '%'],
    ['ap-imageZoom', v => { workbenchDraft.appearance.imageZoom = v; }, '%'],
    ['ap-composerBlur', v => { workbenchDraft.appearance.composerBlur = v; }, ' px'],
    ['ap-menuBlur', v => { workbenchDraft.appearance.menuBlur = v; }, ' px'],
    ['ap-menuTransparency', v => { workbenchDraft.appearance.menuTransparency = v; }, '%'],
    ['ap-borderOpacity', v => { workbenchDraft.appearance.borderOpacity = v; }, '%'],
    ['ap-sidebar', v => { workbenchDraft.appearance.surfaceTransparency.sidebar = v; }, '%'],
    ['ap-message', v => { workbenchDraft.appearance.surfaceTransparency.message = v; }, '%'],
    ['ap-messageFocused', v => { workbenchDraft.appearance.surfaceTransparency.messageFocused = v; }, '%'],
    ['ap-composer', v => { workbenchDraft.appearance.surfaceTransparency.composer = v; }, '%'],
    ['ap-composerFocused', v => { workbenchDraft.appearance.surfaceTransparency.composerFocused = v; }, '%'],
  ];
  for (const [id, applyVal, unit] of apSliderMap) {
    el(id).addEventListener('input', e => {
      const val = Number(e.target.value);
      el(id + '-val').textContent = val + unit;
      if (!workbenchDraft) return;
      applyVal(val);
      workbenchDraft.appearancePreset = '';
      setWorkbenchDirty(true);
      renderLivePreview();
      renderPresetChips();
    });
  }
  el('ap-safeArea').addEventListener('change', e => {
    if (!workbenchDraft) return;
    workbenchDraft.appearance.safeArea = e.target.value;
    setWorkbenchDirty(true);
    renderLivePreview();
  });
  el('ap-shell').addEventListener('change', e => {
    if (!workbenchDraft) return;
    workbenchDraft.appearance.shell = e.target.value;
    workbenchDraft.appearancePreset = '';
    setWorkbenchDirty(true);
    renderLivePreview();
    renderPresetChips();
  });

  function wireColorPair(inputId, pickId, setter) {
    el(pickId).addEventListener('input', e => {
      el(inputId).value = e.target.value;
      if (!workbenchDraft) return;
      setter(e.target.value);
      workbenchDraft.appearancePreset = '';
      setWorkbenchDirty(true);
      renderLivePreview();
      renderPresetChips();
    });
    el(inputId).addEventListener('input', e => {
      const v = e.target.value.trim();
      if (/^#[0-9a-fA-F]{6}$/.test(v)) el(pickId).value = v;
      if (!workbenchDraft) return;
      setter(v);
      workbenchDraft.appearancePreset = '';
      setWorkbenchDirty(true);
      renderLivePreview();
    });
  }
  for (const key of ['overlayColor', 'textColor', 'mutedColor', 'composerColor', 'menuColor', 'caretColor']) {
    wireColorPair('ap-' + key, 'ap-' + key + '-pick', v => { workbenchDraft.appearance[key] = v; });
  }
  wireColorPair('enhance-accent', 'enhance-accent-pick', v => { workbenchDraft.accent = v; });

  el('enhance-css').addEventListener('input', e => {
    if (!workbenchDraft) return;
    workbenchDraft.customCss = e.target.value;
    setWorkbenchDirty(true);
  });
  el('enhance-splashDurationMs').addEventListener('input', e => {
    el('splash-duration-val').textContent = (Number(e.target.value) / 1000).toFixed(1) + ' s';
  });
  el('enhance-splashDurationMs').addEventListener('change', e => {
    saveEnhancePatch({ splashDurationMs: Number(e.target.value) }, enhanceSavedToast('停留时长已更新'));
  });
  el('enhance-welcomeTitle').addEventListener('change', e => {
    saveEnhancePatch({ welcomeTitle: e.target.value.trim() }, enhanceSavedToast('欢迎标题已更新'));
  });
  el('enhance-welcomeSubtitle').addEventListener('change', e => {
    saveEnhancePatch({ welcomeSubtitle: e.target.value.trim() }, enhanceSavedToast('欢迎副标题已更新'));
  });

  function wireAssetUpload(kind) {
    const fileInput = el(kind + '-file');
    el(kind + '-pick').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (!file) return;
      if (file.size > 10 * 1024 * 1024) {
        showError('图片大小不能超过 10 MB。');
        return;
      }
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          renderAssets(await api('api/assets/upload', {
            method: 'POST',
            body: { kind, dataUrl: String(reader.result || '') },
            timeout: 30000,
          }));
          showToast(kind === 'wallpaper' ? '壁纸已上传并生效' : '画面图片已上传');
        } catch (err) { showError(err.message); }
      };
      reader.readAsDataURL(file);
    });
    el(kind + '-clear').addEventListener('click', async () => {
      try {
        renderAssets(await api('api/assets/clear', { method: 'POST', body: { kind } }));
        showToast(kind === 'wallpaper' ? '壁纸已清除' : '画面图片已清除');
      } catch (err) { showError(err.message); }
    });
  }
  wireAssetUpload('wallpaper');
  wireAssetUpload('splash');

  el('enhance-theme').addEventListener('change', e => {
    if (workbenchDraft) { workbenchDraft.theme = e.target.value; setWorkbenchDirty(true); renderLivePreview(); }
  });

  el('workbench-revert').addEventListener('click', () => {
    if (!currentConfig?.enhance) return;
    workbenchDraft = draftFromEnhance(currentConfig.enhance);
    setWorkbenchDirty(false);
    syncDraftToInputs();
    renderPresetChips();
    renderLivePreview();
    showToast('已撤销未保存的草稿');
  });

  async function toggleSkinPause() {
    const nextPaused = !(currentConfig?.enhance?.skinPaused === true);
    try {
      const res = await api('api/themes/pause', { method: 'POST', body: { paused: nextPaused } });
      renderConfig(res.config);
      showToast(res.message);
    } catch (err) { showError(err.message); }
  }
  el('skin-pause-toggle').addEventListener('click', toggleSkinPause);
  el('local-pause-toggle').addEventListener('click', toggleSkinPause);

  el('instance-form').addEventListener('submit', async e => {
    e.preventDefault();
    const name = el('inst-name').value.trim();
    const model = el('inst-model').value.trim();
    if (!name) return;
    try {
      const res = await api('api/launcher/instances', { method: 'POST', body: { name, model } });
      el('inst-name').value = '';
      el('inst-model').value = '';
      renderLauncher(res);
      showToast('已创建隔离实例「' + name + '」');
    } catch (err) { showError(err.message); }
  });

  el('enhance-save').addEventListener('click', async () => {
    const patch = {
      theme: el('enhance-theme').value,
      accent: el('enhance-accent').value.trim(),
      customCss: el('enhance-css').value,
      wallpaperEnabled: el('enhance-wallpaperEnabled').checked,
      wallpaperOpacity: Number(el('enhance-wallpaperOpacity').value) / 100,
      wallpaperBlur: Number(el('enhance-wallpaperBlur').value),
      welcomeTitle: el('enhance-welcomeTitle').value.trim(),
      welcomeSubtitle: el('enhance-welcomeSubtitle').value.trim(),
      splashDurationMs: Number(el('enhance-splashDurationMs').value),
      appearancePreset: workbenchDraft?.appearancePreset || '',
      appearance: workbenchDraft?.appearance || DEFAULT_AP,
      skinPaused: false,
    };
    try {
      const res = await api('api/enhance', { method: 'PUT', body: patch });
      setWorkbenchDirty(false);
      renderConfig(res);
      showToast(enhanceSavedToast('外观设置已保存并热更新'));
    } catch (err) { showError(err.message); }
  });

  /* ---------- Inline Save Current Appearance as Theme (no window.prompt) ---------- */
  function wireSaveCurrentRow(triggerId, rowId, inputId, confirmId, cancelId) {
    el(triggerId).addEventListener('click', () => {
      el(rowId).hidden = false;
      el(inputId).focus();
    });
    el(cancelId).addEventListener('click', () => {
      el(rowId).hidden = true;
      el(inputId).value = '';
    });
    el(confirmId).addEventListener('click', async () => {
      const name = el(inputId).value.trim();
      if (!name) { showError('请输入主题名称。'); return; }
      try {
        const res = await api('api/themes/local/save-current', {
          method: 'POST',
          body: { name, appearance: workbenchDraft?.appearance },
        });
        el(rowId).hidden = true;
        el(inputId).value = '';
        localThemesData.themes = res.themes || [];
        renderLocalThemes();
        showToast(res.message || '已另存为本地主题');
      } catch (err) { showError(err.message); }
    });
  }
  wireSaveCurrentRow('workbench-save-theme', 'workbench-save-theme-row', 'workbench-theme-name', 'workbench-theme-confirm', 'workbench-theme-cancel');
  wireSaveCurrentRow('local-save-current', 'local-save-theme-row', 'local-theme-name', 'local-theme-confirm', 'local-theme-cancel');

  /* ---------- D2 Local Theme Library ---------- */
  function renderLocalThemes() {
    const grid = el('local-themes-grid');
    if (!grid) return;
    const themes = localThemesData.themes || [];
    const activeId = currentConfig?.enhance?.activeThemeId || localThemesData.activeThemeId || '';
    const paused = currentConfig?.enhance?.skinPaused === true;
    const frag = document.createDocumentFragment();
    if (!themes.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-row';
      empty.textContent = '暂无本地主题。你可以导入 DreamSkin .zip 包、去社区市场下载，或把当前壁纸与配色另存为主题。';
      frag.appendChild(empty);
      grid.replaceChildren(frag);
      return;
    }
    for (const theme of themes) {
      const isActive = theme.id === activeId && !paused;
      const card = document.createElement('div');
      card.className = 'theme-card' + (isActive ? ' active' : '');
      const cover = document.createElement('div');
      cover.className = 'theme-cover';
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.alt = theme.name;
      img.src = `${theme.coverPath}?token=${encodeURIComponent(token)}&t=${theme.updatedAt || 0}`;
      cover.appendChild(img);
      if (isActive) {
        const b = document.createElement('span');
        b.className = 'theme-cover-badge';
        b.textContent = '当前使用';
        cover.appendChild(b);
      }
      const body = document.createElement('div');
      body.className = 'theme-body';
      const title = document.createElement('div');
      title.className = 'theme-title';
      title.textContent = theme.name;
      const meta = document.createElement('div');
      meta.className = 'theme-meta';
      const srcLabel = theme.source === 'market' ? '社区市场' : theme.source === 'import' ? 'ZIP 导入' : '自定义';
      meta.textContent = [theme.author || srcLabel, theme.version ? 'v' + theme.version : '', theme.license].filter(Boolean).join(' · ');
      if (theme.hasSafeCss) {
        const cssTag = document.createElement('span');
        cssTag.className = 'tag';
        cssTag.textContent = 'Safe CSS';
        meta.appendChild(cssTag);
      }
      const actions = document.createElement('div');
      actions.className = 'theme-actions';
      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'btn ' + (isActive ? 'btn-ghost' : 'btn-primary');
      applyBtn.textContent = isActive ? '重新应用' : '应用';
      applyBtn.addEventListener('click', async () => {
        try {
          const res = await api('api/themes/local/apply', { method: 'POST', body: { id: theme.id } });
          workbenchDirty = false;
          localThemesData.themes = res.themes || [];
          renderConfig(res.config);
          renderLocalThemes();
          showToast(enhanceSavedToast(res.message));
        } catch (err) { showError(err.message); }
      });
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-ghost danger-text';
      const armed = confirmDeleteThemes.has(theme.id);
      delBtn.textContent = armed ? '确认删除' : '删除';
      delBtn.addEventListener('click', async () => {
        if (!confirmDeleteThemes.has(theme.id)) {
          confirmDeleteThemes.add(theme.id);
          renderLocalThemes();
          setTimeout(() => {
            if (confirmDeleteThemes.delete(theme.id)) renderLocalThemes();
          }, 3500);
          return;
        }
        confirmDeleteThemes.delete(theme.id);
        try {
          const res = await api('api/themes/local/delete', { method: 'POST', body: { id: theme.id } });
          localThemesData.themes = res.themes || [];
          if (res.config) renderConfig(res.config);
          renderLocalThemes();
          showToast('已删除主题「' + theme.name + '」');
        } catch (err) { showError(err.message); }
      });
      actions.append(applyBtn, delBtn);
      body.append(title, meta, actions);
      card.append(cover, body);
      frag.appendChild(card);
    }
    grid.replaceChildren(frag);
  }

  async function loadLocalThemes() {
    try {
      const data = await api('api/themes/local');
      localThemesData = data;
      localThemesLoaded = true;
      if (Array.isArray(data.presets) && data.presets.length) {
        workbenchPresets = data.presets;
        renderPresetChips();
      }
      renderLocalThemes();
    } catch (err) { showError(err.message); }
  }

  el('local-themes-refresh').addEventListener('click', loadLocalThemes);
  el('theme-zip-pick').addEventListener('click', () => el('theme-zip-file').click());
  el('theme-zip-file').addEventListener('change', () => {
    const file = el('theme-zip-file').files?.[0];
    el('theme-zip-file').value = '';
    if (!file) return;
    if (file.size > 32 * 1024 * 1024) { showError('主题 ZIP 不能超过 32 MB。'); return; }
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const raw = String(reader.result || '');
        const comma = raw.indexOf(',');
        const base64 = comma >= 0 ? raw.slice(comma + 1) : raw;
        const res = await api('api/themes/local/import', {
          method: 'POST',
          body: { base64, filename: file.name },
          timeout: 60000,
        });
        localThemesData.themes = res.themes || [];
        renderLocalThemes();
        showToast(res.message || '主题包已导入');
      } catch (err) { showError(err.message); }
    };
    reader.readAsDataURL(file);
  });

  /* ---------- D1 DreamSkin Community Market ---------- */
  function renderMarket(data) {
    const grid = el('market-grid');
    const pager = el('market-pager');
    const items = Array.isArray(data?.items) ? data.items : [];
    marketTotal = Number(data?.total) || 0;
    marketOffset = Number(data?.offset) || 0;
    const frag = document.createDocumentFragment();
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-row';
      empty.textContent = '未找到匹配的社区主题';
      frag.appendChild(empty);
      grid.replaceChildren(frag);
      pager.hidden = true;
      return;
    }
    for (const item of items) {
      const card = document.createElement('div');
      card.className = 'theme-card';
      const cover = document.createElement('div');
      cover.className = 'theme-cover';
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.alt = item.name;
      img.src = `api/themes/market/thumb/${encodeURIComponent(item.id)}?token=${encodeURIComponent(token)}`;
      cover.appendChild(img);
      if (item.installedLocalId) {
        const b = document.createElement('span');
        b.className = 'theme-cover-badge';
        b.textContent = '已下载';
        cover.appendChild(b);
      }
      const body = document.createElement('div');
      body.className = 'theme-body';
      const title = document.createElement('div');
      title.className = 'theme-title';
      title.textContent = item.name;
      const meta = document.createElement('div');
      meta.className = 'theme-meta num';
      meta.textContent = [item.authorDisplayName, `↓${item.downloadCount}`, `♥${item.favoriteCount}`, item.packageBytes ? formatBytes(item.packageBytes) : ''].filter(Boolean).join(' · ');
      const actions = document.createElement('div');
      actions.className = 'theme-actions';
      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'btn btn-ghost';
      dlBtn.textContent = item.installedLocalId ? '更新' : '下载';
      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'btn btn-primary';
      applyBtn.textContent = '下载并应用';

      const runDownload = async apply => {
        dlBtn.disabled = true;
        applyBtn.disabled = true;
        try {
          const res = await api('api/themes/market/download', {
            method: 'POST',
            body: { id: item.id, apply },
            timeout: 90000,
          });
          localThemesData.themes = res.themes || [];
          item.installedLocalId = res.theme?.id || item.installedLocalId;
          if (res.config) {
            workbenchDirty = false;
            renderConfig(res.config);
          }
          renderLocalThemes();
          renderMarket({ items, total: marketTotal, offset: marketOffset });
          showToast(apply ? enhanceSavedToast(res.message) : (res.message || '已下载到本地主题'));
        } catch (err) {
          showError(err.message);
        } finally {
          dlBtn.disabled = false;
          applyBtn.disabled = false;
        }
      };
      dlBtn.addEventListener('click', () => runDownload(false));
      applyBtn.addEventListener('click', () => runDownload(true));

      actions.append(dlBtn, applyBtn);
      body.append(title, meta, actions);
      card.append(cover, body);
      frag.appendChild(card);
    }
    grid.replaceChildren(frag);
    const page = Math.floor(marketOffset / 18) + 1;
    const totalPages = Math.max(1, Math.ceil(marketTotal / 18));
    el('market-page-info').textContent = `第 ${page} / ${totalPages} 页（共 ${marketTotal} 个）`;
    el('market-prev').disabled = marketOffset <= 0;
    el('market-next').disabled = marketOffset + 18 >= marketTotal;
    pager.hidden = marketTotal <= 18;
  }

  async function loadMarket(offset = marketOffset) {
    const grid = el('market-grid');
    grid.innerHTML = '<div class="empty-row">正在加载 DreamSkin 社区主题…</div>';
    try {
      const qs = new URLSearchParams({ sort: marketSort, offset: String(Math.max(0, offset)), ...(marketQuery ? { q: marketQuery } : {}) });
      const data = await api(`api/themes/market?${qs}`, { timeout: 30000 });
      marketLoaded = true;
      renderMarket(data);
    } catch (err) {
      grid.innerHTML = '';
      const empty = document.createElement('div');
      empty.className = 'empty-row warning';
      empty.textContent = err.message || '市场加载失败，请稍后重试。';
      grid.appendChild(empty);
      el('market-pager').hidden = true;
    }
  }

  document.querySelectorAll('#market-sorts button').forEach(btn => {
    btn.addEventListener('click', () => {
      marketSort = btn.dataset.sort;
      document.querySelectorAll('#market-sorts button').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
      loadMarket(0);
    });
  });
  el('market-search').addEventListener('input', e => {
    clearTimeout(marketTimer);
    marketQuery = e.target.value.trim();
    marketTimer = setTimeout(() => loadMarket(0), 380);
  });
  el('market-refresh').addEventListener('click', () => loadMarket(marketOffset));
  el('market-prev').addEventListener('click', () => loadMarket(Math.max(0, marketOffset - 18)));
  el('market-next').addEventListener('click', () => loadMarket(marketOffset + 18));

  /* ---------- D6 Windows Enhanced Launch Shortcuts ---------- */
  function renderShortcutStatus(data) {
    const text = el('shortcut-status-text');
    if (!text) return;
    if (!data?.supported) {
      text.textContent = '增强启动快捷方式仅支持 Windows 系统。';
      return;
    }
    const parts = [
      '开始菜单：' + (data.startMenu?.exists ? '已创建' : '未创建'),
      '桌面：' + (data.desktop?.exists ? '已创建' : '未创建'),
    ];
    text.textContent = parts.join(' · ') + '（通过快捷方式启动可保留官方图标并开启端口 9229）';
  }

  async function loadShortcutStatus() {
    try {
      renderShortcutStatus(await api('api/shortcut'));
      shortcutLoaded = true;
    } catch (err) {
      const t = el('shortcut-status-text');
      if (t) t.textContent = err.message || '读取状态失败';
    }
  }

  async function installShortcutAt(target) {
    try {
      const res = await api('api/shortcut/install', { method: 'POST', body: { target } });
      renderShortcutStatus(res.status);
      showToast(res.message || '已创建快捷方式');
    } catch (err) { showError(err.message); }
  }
  el('shortcut-install-start').addEventListener('click', () => installShortcutAt('startmenu'));
  el('shortcut-install-desktop').addEventListener('click', () => installShortcutAt('desktop'));
  el('shortcut-install-both').addEventListener('click', () => installShortcutAt('both'));
  el('shortcut-remove').addEventListener('click', async () => {
    try {
      const res = await api('api/shortcut/remove', { method: 'POST', body: { target: 'both' } });
      renderShortcutStatus(res.status);
      showToast(res.message || '已移除快捷方式');
    } catch (err) { showError(err.message); }
  });

  /* ---------- B7 Local Project Kanban ---------- */
  function currentProject() {
    const list = projectsData.projects || [];
    if (!activeProjectCwd && list.length) activeProjectCwd = list[0].cwd;
    return list.find(p => p.cwd === activeProjectCwd) || list[0] || null;
  }

  function renderProjects() {
    const select = el('project-select');
    const list = projectsData.projects || [];
    select.replaceChildren();
    for (const p of list) {
      const opt = document.createElement('option');
      opt.value = p.cwd;
      opt.textContent = `${p.name} (${p.sessionCount} 会话)`;
      if (p.cwd === (activeProjectCwd || list[0]?.cwd)) opt.selected = true;
      select.appendChild(opt);
    }

    const proj = currentProject();
    el('project-notes').value = proj?.notes || '';
    const cols = { todo: el('kb-col-todo'), doing: el('kb-col-doing'), done: el('kb-col-done') };
    const counts = { todo: 0, doing: 0, done: 0 };
    Object.values(cols).forEach(c => c.replaceChildren());

    if (proj) {
      for (const task of (proj.tasks || [])) {
        const st = cols[task.status] ? task.status : 'todo';
        counts[st] += 1;
        const card = document.createElement('div');
        card.className = 'kanban-card';
        const title = document.createElement('div');
        title.className = 'kanban-card-title';
        title.textContent = task.title;
        const actions = document.createElement('div');
        actions.className = 'kanban-card-actions';

        if (task.priority === 'high') {
          const b = document.createElement('span');
          b.className = 'badge badge-caution';
          b.textContent = '高优';
          actions.appendChild(b);
        }
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'btn btn-ghost';
        copyBtn.textContent = '复制';
        copyBtn.addEventListener('click', () => {
          navigator.clipboard?.writeText(task.detail ? `${task.title}\n${task.detail}` : task.title);
          showToast('已复制任务内容');
        });
        actions.appendChild(copyBtn);

        const nextStatus = st === 'todo' ? 'doing' : st === 'doing' ? 'done' : 'todo';
        const moveLabel = st === 'todo' ? '开始' : st === 'doing' ? '完成' : '重开';
        const moveBtn = document.createElement('button');
        moveBtn.type = 'button';
        moveBtn.className = 'btn btn-ghost';
        moveBtn.textContent = moveLabel;
        moveBtn.addEventListener('click', async () => {
          projectsData = await api('api/projects/task', { method: 'PUT', body: { cwd: proj.cwd, taskId: task.id, status: nextStatus } });
          renderProjects();
        });
        actions.appendChild(moveBtn);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-ghost danger-text';
        delBtn.textContent = '删';
        delBtn.addEventListener('click', async () => {
          projectsData = await api('api/projects/task/delete', { method: 'POST', body: { cwd: proj.cwd, taskId: task.id } });
          renderProjects();
        });
        actions.appendChild(delBtn);

        card.append(title, actions);
        cols[st].appendChild(card);
      }
    }
    el('kb-count-todo').textContent = String(counts.todo);
    el('kb-count-doing').textContent = String(counts.doing);
    el('kb-count-done').textContent = String(counts.done);

    const sBox = el('project-sessions');
    sBox.replaceChildren();
    const recent = proj?.recentSessions || [];
    if (!recent.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-row';
      empty.textContent = '该项目暂无关联会话';
      sBox.appendChild(empty);
    } else {
      for (const s of recent) {
        const row = document.createElement('div');
        row.className = 'turn-row';
        const name = document.createElement('span');
        name.textContent = s.title;
        name.style.overflow = 'hidden';
        name.style.textOverflow = 'ellipsis';
        name.style.whiteSpace = 'nowrap';
        const meta = document.createElement('span');
        meta.className = 'meta-text num';
        meta.textContent = [s.model, relativeTime(s.updatedAt)].filter(Boolean).join(' · ');
        row.append(name, meta);
        sBox.appendChild(row);
      }
    }
  }

  async function loadProjects() {
    try {
      projectsData = await api('api/projects');
      projectsLoaded = true;
      renderProjects();
    } catch (err) { showError(err.message); }
  }

  el('project-select').addEventListener('change', e => { activeProjectCwd = e.target.value; renderProjects(); });
  el('project-refresh').addEventListener('click', loadProjects);
  el('project-open').addEventListener('click', async () => {
    const proj = currentProject();
    if (!proj) return;
    try { await api('api/projects/open', { method: 'POST', body: { cwd: proj.cwd } }); }
    catch (err) { showError(err.message); }
  });
  el('task-form').addEventListener('submit', async e => {
    e.preventDefault();
    const proj = currentProject();
    const title = el('task-title').value.trim();
    if (!proj || !title) return;
    try {
      projectsData = await api('api/projects/task', {
        method: 'POST',
        body: { cwd: proj.cwd, title, priority: el('task-priority').value },
      });
      el('task-title').value = '';
      renderProjects();
    } catch (err) { showError(err.message); }
  });
  el('project-notes-save').addEventListener('click', async () => {
    const proj = currentProject();
    if (!proj) return;
    try {
      projectsData = await api('api/projects/notes', { method: 'PUT', body: { cwd: proj.cwd, notes: el('project-notes').value } });
      showToast('项目备注已保存');
    } catch (err) { showError(err.message); }
  });

  /* ---------- Sessions (A4 + B2) ---------- */
  function visibleSessionItems() {
    const q = sessionSearch.trim().toLowerCase();
    const list = sessionFilter === 'trash'
      ? sessionsData.trash
      : sessionsData.sessions.filter(s => {
          if (sessionFilter === 'active') return !s.archived;
          if (sessionFilter === 'archived') return s.archived;
          return true;
        });
    if (!q) return list;
    return list.filter(item =>
      (item.title || '').toLowerCase().includes(q) ||
      (item.project || '').toLowerCase().includes(q) ||
      (item.model || '').toLowerCase().includes(q),
    );
  }

  function renderSessions() {
    el('sessions-hint').hidden = !sessionsData.codexRunning;
    el('trash-count').textContent = String(sessionsData.trash.length);
    document.querySelectorAll('.filter-pills button').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.filter === sessionFilter));
    });

    const items = visibleSessionItems();
    const isTrash = sessionFilter === 'trash';
    const selSet = isTrash ? selectedTrash : selectedSessions;
    const bulk = el('sessions-bulk');
    const purgeAllBtn = el('sessions-purge-all');
    const bulkBtn = el('sessions-bulk-action');

    bulk.hidden = !(selSet.size > 0 || (isTrash && sessionsData.trash.length > 0));
    el('sessions-selected-text').textContent = isTrash && !selSet.size
      ? '回收站共 ' + sessionsData.trash.length + ' 项'
      : '已选择 ' + selSet.size + ' 项';
    bulkBtn.hidden = selSet.size === 0;
    bulkBtn.textContent = isTrash ? '还原选中 (' + selSet.size + ')' : '删除选中 (' + selSet.size + ')';
    bulkBtn.className = 'btn ' + (isTrash ? 'btn-primary' : 'btn-danger');
    purgeAllBtn.hidden = !(isTrash && sessionsData.trash.length > 0);

    const container = el('sessions-list');
    const fragment = document.createDocumentFragment();
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-row';
      empty.textContent = isTrash ? '回收站为空' : '没有匹配的会话';
      fragment.appendChild(empty);
      container.replaceChildren(fragment);
      return;
    }

    for (const item of items) {
      const key = isTrash ? item.trashId : item.id;
      const row = document.createElement('div');
      row.className = 'session-row';

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = selSet.has(key);
      cb.addEventListener('change', () => {
        if (cb.checked) selSet.add(key);
        else selSet.delete(key);
        renderSessions();
      });

      const body = document.createElement('div');
      body.className = 'session-body';
      const title = document.createElement('div');
      title.className = 'session-title';
      title.textContent = item.title;

      const meta = document.createElement('div');
      meta.className = 'session-meta';
      if (item.project) {
        const p = document.createElement('span');
        p.className = 'tag';
        p.textContent = item.project;
        meta.appendChild(p);
      }
      if (item.archived) {
        const a = document.createElement('span');
        a.className = 'tag';
        a.textContent = '已归档';
        meta.appendChild(a);
      }
      const parts = [];
      if (item.model) parts.push(item.model);
      if (item.tokensUsed > 0) parts.push(formatTokens(item.tokensUsed) + ' tok');
      if (item.bytes > 0) parts.push(formatBytes(item.bytes));
      const ts = isTrash ? item.deletedAt : item.updatedAt;
      if (ts) parts.push((isTrash ? '删除于 ' : '') + relativeTime(ts));
      if (parts.length) {
        const span = document.createElement('span');
        span.className = 'num';
        span.textContent = parts.join(' · ');
        meta.appendChild(span);
      }
      body.append(title, meta);

      const actions = document.createElement('div');
      actions.className = 'session-actions';
      if (isTrash) {
        const restoreBtn = document.createElement('button');
        restoreBtn.type = 'button';
        restoreBtn.className = 'btn btn-ghost';
        restoreBtn.textContent = '还原';
        restoreBtn.addEventListener('click', () => handleRestore([item.trashId]));
        const purgeBtn = document.createElement('button');
        purgeBtn.type = 'button';
        purgeBtn.className = 'btn btn-ghost danger-text';
        purgeBtn.textContent = '彻底删除';
        purgeBtn.addEventListener('click', () => handlePurge({ trashIds: [item.trashId] }));
        actions.append(restoreBtn, purgeBtn);
      } else {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-ghost danger-text';
        delBtn.textContent = '删除';
        delBtn.addEventListener('click', () => handleDelete([item.id]));
        actions.appendChild(delBtn);
      }
      row.append(cb, body, actions);
      fragment.appendChild(row);
    }
    container.replaceChildren(fragment);
  }

  async function loadSessions() {
    el('sessions-refresh').disabled = true;
    try {
      sessionsData = await api('api/sessions');
      sessionsLoaded = true;
      showError('');
      renderSessions();
    } catch (err) { showError(err.message); }
    finally { el('sessions-refresh').disabled = false; }
  }

  async function handleDelete(ids) {
    try {
      const res = await api('api/sessions/delete', { method: 'POST', body: { ids } });
      ids.forEach(id => selectedSessions.delete(id));
      sessionsData = { sessions: res.sessions, trash: res.trash, codexRunning: res.codexRunning };
      renderSessions();
      if (res.deleted?.length) {
        showToast('已移入回收站（' + res.deleted.length + ' 项，' + formatBytes(res.freedBytes) + '）', '撤销', () => handleRestore(res.deleted));
      }
    } catch (err) { showError(err.message); }
  }

  async function handleRestore(trashIds) {
    try {
      const res = await api('api/sessions/restore', { method: 'POST', body: { trashIds } });
      trashIds.forEach(id => selectedTrash.delete(id));
      sessionsData = { sessions: res.sessions, trash: res.trash, codexRunning: res.codexRunning };
      renderSessions();
      showToast('已还原 ' + (res.restored || 0) + ' 个会话');
    } catch (err) { showError(err.message); }
  }

  async function handlePurge(payload) {
    try {
      const res = await api('api/sessions/purge', { method: 'POST', body: payload });
      selectedTrash.clear();
      sessionsData = { sessions: res.sessions, trash: res.trash, codexRunning: res.codexRunning };
      renderSessions();
      showToast('已彻底删除 ' + (res.purged || 0) + ' 项，释放 ' + formatBytes(res.freedBytes));
    } catch (err) { showError(err.message); }
  }

  el('session-search').addEventListener('input', e => { sessionSearch = e.target.value; renderSessions(); });
  document.querySelectorAll('.filter-pills button').forEach(btn => {
    btn.addEventListener('click', () => { sessionFilter = btn.dataset.filter; renderSessions(); });
  });
  el('sessions-refresh').addEventListener('click', loadSessions);
  el('sessions-select-all').addEventListener('click', () => {
    const isTrash = sessionFilter === 'trash';
    const selSet = isTrash ? selectedTrash : selectedSessions;
    for (const item of visibleSessionItems()) selSet.add(isTrash ? item.trashId : item.id);
    renderSessions();
  });
  el('sessions-bulk-action').addEventListener('click', () => {
    if (sessionFilter === 'trash') handleRestore([...selectedTrash]);
    else handleDelete([...selectedSessions]);
  });
  el('sessions-purge-all').addEventListener('click', () => handlePurge({ all: true }));

  /* ---------- Cleanup (A7) ---------- */
  function renderCleanup() {
    if (!cleanupData) return;
    el('cleanup-hint').hidden = !cleanupData.codexRunning;
    let checkedBytes = 0;
    const container = el('cleanup-list');
    const fragment = document.createDocumentFragment();
    const riskLabel = { safe: ['安全', 'badge-safe'], normal: ['常规', 'badge-normal'], caution: ['谨慎', 'badge-caution'] };

    for (const cat of cleanupData.categories) {
      if (selectedCleanup.has(cat.id)) checkedBytes += cat.bytes;
      const row = document.createElement('label');
      row.className = 'cleanup-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = selectedCleanup.has(cat.id);
      cb.disabled = cat.files === 0;
      cb.addEventListener('change', () => {
        if (cb.checked) selectedCleanup.add(cat.id);
        else selectedCleanup.delete(cat.id);
        renderCleanup();
      });
      const info = document.createElement('span');
      info.className = 'row-copy';
      const title = document.createElement('strong');
      title.textContent = cat.label;
      const [badgeText, badgeClass] = riskLabel[cat.risk] || ['常规', 'badge-normal'];
      const badge = document.createElement('span');
      badge.className = 'badge ' + badgeClass;
      badge.textContent = badgeText;
      title.appendChild(badge);
      const sub = document.createElement('small');
      sub.textContent = cat.description + ' · ' + cat.files + ' 个文件';
      info.append(title, sub);
      const size = document.createElement('span');
      size.className = 'cleanup-size num';
      size.textContent = formatBytes(cat.bytes);
      row.append(cb, info, size);
      fragment.appendChild(row);
    }

    container.replaceChildren(fragment);
    el('cleanup-total').textContent = formatBytes(checkedBytes);
    el('cleanup-run').disabled = checkedBytes === 0 && ![...selectedCleanup].some(id => cleanupData.categories.find(c => c.id === id && c.files > 0));
  }

  async function loadCleanup() {
    el('cleanup-scan').disabled = true;
    try {
      cleanupData = await api('api/cleanup');
      if (!cleanupLoaded) {
        selectedCleanup.clear();
        for (const cat of cleanupData.categories) {
          if (cat.defaultSelected && cat.files > 0) selectedCleanup.add(cat.id);
        }
      }
      cleanupLoaded = true;
      showError('');
      renderCleanup();
    } catch (err) { showError(err.message); }
    finally { el('cleanup-scan').disabled = false; }
  }

  el('cleanup-scan').addEventListener('click', () => { el('cleanup-result').textContent = ''; loadCleanup(); });
  el('cleanup-run').addEventListener('click', async () => {
    const categories = [...selectedCleanup];
    if (!categories.length) return;
    el('cleanup-run').disabled = true;
    try {
      const res = await api('api/cleanup', { method: 'POST', body: { categories }, timeout: 60000 });
      cleanupData = res.scan;
      selectedCleanup.clear();
      renderCleanup();
      const skipped = res.skippedFiles ? '，跳过 ' + res.skippedFiles + ' 个占用文件' : '';
      el('cleanup-result').textContent = '已清理 ' + res.removedFiles + ' 个文件，释放 ' + formatBytes(res.freedBytes) + skipped + '。';
      showToast('已释放 ' + formatBytes(res.freedBytes));
    } catch (err) { showError(err.message); }
    finally { renderCleanup(); }
  });

  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncConfig(); });
  setInterval(() => { if (!document.hidden && (activeTab === 'widget' || activeTab === 'compression')) syncConfig(); }, 4000);
  syncConfig();
})();
