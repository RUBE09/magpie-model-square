(() => {
  const text = {
    connecting: '正在连接模型广场…',
    remote: '请更新 Magpie 以支持插件本地服务，或在服务器上通过 SSH 转发 4389 端口。',
    invalidPort: '模型广场服务端口无效。',
    failed: '连接失败',
  };
  const status = document.getElementById('status');
  try {
    status.textContent = text.connecting;
    const ready = window.magpie?.ready;
    Promise.resolve(ready).then(async (theme) => {
      const config = (await window.magpie?.options?.get?.()) || {};
      const port = Number(config.port ?? 4389);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(text.invalidPort);
      let service = window.magpie?.service;
      if (!service) {
        const host = String(location.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
        const local = !host || host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\./.test(host);
        if (!local) {
          status.textContent = text.remote;
          return;
        }
        service = `http://127.0.0.1:${port}/`;
      }
      const url = new URL(service, location.href);
      url.searchParams.set('uiOrigin', url.origin);
      if (theme?.dark != null) url.searchParams.set('theme', theme.dark ? 'dark' : 'light');
      if (theme?.lang) url.searchParams.set('lang', theme.lang);
      location.replace(url.href);
    }).catch((error) => {
      status.textContent = `${text.failed}：${String(error?.message || error)}`;
    });
  } catch (error) {
    status.textContent = `${text.failed}：${String(error?.message || error)}`;
  }
})();
