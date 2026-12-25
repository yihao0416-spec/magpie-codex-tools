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
  let projectsLoaded = false;
  let sessionsLoaded = false;
  let cleanupLoaded = false;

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

  function switchTab(name) {
    activeTab = name;
    for (const btn of tabButtons) btn.setAttribute('aria-selected', String(btn.dataset.tab === name));
    for (const panel of tabPanels) panel.hidden = panel.id !== 'panel-' + name;
    if (name === 'enhance' && !enhanceLoaded) { enhanceLoaded = true; loadLauncher(); loadAssets(); }
    if (name === 'projects' && !projectsLoaded) loadProjects();
    if (name === 'sessions' && !sessionsLoaded) loadSessions();
    if (name === 'cleanup' && !cleanupLoaded) loadCleanup();
  }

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

  function renderEnhanceFields(enhance) {
    if (!enhance) return;
    el('enhance-requestStatus').checked = enhance.requestStatus !== false;
    el('enhance-topOverview').checked = enhance.topOverview !== false;
    el('enhance-theme').value = enhance.theme || 'default';
    el('enhance-accent').value = enhance.accent || '';
    el('enhance-css').value = enhance.customCss || '';
    el('enhance-wallpaperEnabled').checked = enhance.wallpaperEnabled === true;
    const opacityPct = Math.round((Number(enhance.wallpaperOpacity) || 0.26) * 100);
    el('enhance-wallpaperOpacity').value = String(opacityPct);
    el('wallpaper-opacity-val').textContent = opacityPct + '%';
    const blurPx = Math.round(Number(enhance.wallpaperBlur) ?? 4);
    el('enhance-wallpaperBlur').value = String(blurPx);
    el('wallpaper-blur-val').textContent = blurPx + ' px';
    el('enhance-welcomeEnabled').checked = enhance.welcomeEnabled === true;
    el('enhance-splashEnabled').checked = enhance.splashEnabled === true;
    el('enhance-welcomeTitle').value = enhance.welcomeTitle || '';
    el('enhance-welcomeSubtitle').value = enhance.welcomeSubtitle || '';
    const durMs = Math.round(Number(enhance.splashDurationMs) || 1200);
    el('enhance-splashDurationMs').value = String(durMs);
    el('splash-duration-val').textContent = (durMs / 1000).toFixed(1) + ' s';
  }

  function renderAssets(data) {
    const wpUrl = data?.wallpaperUrl || '';
    el('wallpaper-preview').src = wpUrl;
    el('wallpaper-preview').hidden = !wpUrl;
    el('wallpaper-empty').hidden = Boolean(wpUrl);
    el('wallpaper-clear').hidden = !wpUrl;

    const spUrl = data?.splashUrl || '';
    el('splash-preview').src = spUrl;
    el('splash-preview').hidden = !spUrl;
    el('splash-empty').hidden = Boolean(spUrl);
    el('splash-clear').hidden = !spUrl;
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

  for (const key of ['requestStatus', 'topOverview', 'wallpaperEnabled', 'welcomeEnabled', 'splashEnabled']) {
    el('enhance-' + key).addEventListener('change', e => {
      saveEnhancePatch({ [key]: e.target.checked }, enhanceSavedToast('已保存并热更新'));
    });
  }
  el('enhance-wallpaperOpacity').addEventListener('input', e => {
    el('wallpaper-opacity-val').textContent = e.target.value + '%';
  });
  el('enhance-wallpaperOpacity').addEventListener('change', e => {
    saveEnhancePatch({ wallpaperOpacity: Number(e.target.value) / 100 }, enhanceSavedToast('壁纸透明度已更新'));
  });
  el('enhance-wallpaperBlur').addEventListener('input', e => {
    el('wallpaper-blur-val').textContent = e.target.value + ' px';
  });
  el('enhance-wallpaperBlur').addEventListener('change', e => {
    saveEnhancePatch({ wallpaperBlur: Number(e.target.value) }, enhanceSavedToast('壁纸模糊度已更新'));
  });
  el('enhance-splashDurationMs').addEventListener('input', e => {
    el('splash-duration-val').textContent = (Number(e.target.value) / 1000).toFixed(1) + ' s';
  });
  el('enhance-splashDurationMs').addEventListener('change', e => {
    saveEnhancePatch({ splashDurationMs: Number(e.target.value) }, enhanceSavedToast('停留时长已更新'));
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
    saveEnhancePatch({ theme: e.target.value }, enhanceSavedToast('主题已热更新'));
  });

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
      welcomeTitle: el('enhance-welcomeTitle').value.trim(),
      welcomeSubtitle: el('enhance-welcomeSubtitle').value.trim(),
      wallpaperOpacity: Number(el('enhance-wallpaperOpacity').value) / 100,
      wallpaperBlur: Number(el('enhance-wallpaperBlur').value),
      splashDurationMs: Number(el('enhance-splashDurationMs').value),
    };
    try {
      const res = await api('api/enhance', { method: 'PUT', body: patch });
      renderConfig(res);
      showToast(enhanceSavedToast('外观设置已保存并热更新'));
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
