(() => {
  const status = document.getElementById('status');

  async function openPage() {
    try {
      const bridge = window.magpie;
      if (!bridge?.ready) throw new Error('Magpie 页面桥接脚本未加载。');
      const theme = await bridge.ready;
      const query = typeof theme?.dark === 'boolean' ? '?theme=' + (theme.dark ? 'dark' : 'light') : '';
      const service = typeof bridge.service === 'string'
        ? bridge.service
        : typeof bridge.service?.url === 'string' ? bridge.service.url : '';
      if (service) {
        const base = service.endsWith('/') ? service : service + '/';
        location.replace(new URL('app.html' + query, base).href);
        return;
      }
      location.replace('http://127.0.0.1:43177/app.html' + query);
    } catch {
      status.textContent = 'Magpie 页面桥接暂不可用，请稍后重试。';
    }
  }

  openPage();
})();
