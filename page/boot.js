(() => {
  const status = document.getElementById('status');

  async function waitForService(base) {
    if (typeof fetch !== 'function') return true;
    const healthUrl = new URL('health', base).href;
    for (let i = 0; i < 40; i++) {
      try {
        const opts = { cache: 'no-store' };
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
          opts.signal = AbortSignal.timeout(1200);
        }
        const res = await fetch(healthUrl, opts);
        if (res.ok) return true;
      } catch {}
      if (i === 0) status.textContent = '正在等待插件服务启动…';
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return false;
  }

  function showRetry() {
    status.textContent = '插件服务启动超时，请点击重新连接或稍后刷新页面。';
    if (typeof document.createElement !== 'function' || !status.parentElement) return;
    if (document.getElementById('boot-retry')) return;
    const link = document.createElement('a');
    link.id = 'boot-retry';
    link.href = '#';
    link.textContent = ' 重新连接';
    link.addEventListener('click', ev => {
      ev.preventDefault();
      link.remove();
      status.textContent = '正在连接 Magpie 插件服务…';
      openPage();
    });
    status.appendChild(link);
  }

  async function openPage() {
    try {
      const bridge = window.magpie;
      if (!bridge?.ready) throw new Error('Magpie 页面桥接脚本未加载。');
      const theme = await bridge.ready;
      const query = typeof theme?.dark === 'boolean' ? '?theme=' + (theme.dark ? 'dark' : 'light') : '';
      const service = typeof bridge.service === 'string'
        ? bridge.service
        : typeof bridge.service?.url === 'string' ? bridge.service.url : '';
      const rawBase = service || 'http://127.0.0.1:43177/';
      const base = rawBase.endsWith('/') ? rawBase : rawBase + '/';
      const ready = await waitForService(base);
      if (!ready) {
        showRetry();
        return;
      }
      location.replace(new URL('app.html' + query, base).href);
    } catch {
      status.textContent = 'Magpie 页面桥接暂不可用，请稍后重试。';
    }
  }

  openPage();
})();
