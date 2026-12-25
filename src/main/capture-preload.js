'use strict';
/**
 * 录制用 preload：在页面主世界拦截 XMLHttpRequest / fetch，
 * 把「请求 + 响应 JSON」累到 window.__xmuCapture，供主进程读取。
 * 不依赖 DevTools 协议（lnt 站点上 attach 会卡死）。
 */
const { webFrame } = require('electron');

const INJECT = `(() => {
  if (window.__xmuCapture) return;
  const MAX = 400;
  window.__xmuCapture = [];

  const HOSTS = ['course.xmu.edu.cn', 'lnt.xmu.edu.cn', 'course2.xmu.edu.cn'];
  const STATIC = /\\.(js|css|png|jpe?g|gif|svg|woff2?|ttf|ico|mp4|webp|map)(\\?|$)/i;

  const shouldLog = (u) => {
    if (!u || STATIC.test(u)) return false;
    try {
      const h = new URL(u, location.href).hostname;
      return HOSTS.some((x) => h === x || h.endsWith('.' + x));
    } catch (e) { return false; }
  };
  const abs = (u) => { try { return new URL(u, location.href).href; } catch (e) { return u; } };
  const push = (rec) => { if (window.__xmuCapture.length < MAX && rec.json != null) window.__xmuCapture.push(rec); };

  // ---- XHR ----
  const OX = window.XMLHttpRequest;
  function WrappedXHR() {
    const xhr = new OX();
    const rawOpen = xhr.open;
    const rawSend = xhr.send;
    const rawSetHeader = xhr.setRequestHeader;
    let meta = { method: 'GET', url: '', headers: {} };
    xhr.open = function (m, u) { meta.method = m || 'GET'; meta.url = abs(u); return rawOpen.apply(xhr, arguments); };
    xhr.setRequestHeader = function (k, v) { try { meta.headers[k] = v; } catch (e) {} return rawSetHeader.apply(xhr, arguments); };
    xhr.send = function (body) {
      if (shouldLog(meta.url)) {
        const rec = { method: meta.method, url: meta.url, body: typeof body === 'string' ? body : '', headers: meta.headers, status: 0, json: null, via: 'xhr' };
        xhr.addEventListener('load', () => {
          rec.status = xhr.status;
          try { rec.json = JSON.parse(xhr.responseText); } catch (e) {}
          push(rec);
        });
      }
      return rawSend.apply(xhr, arguments);
    };
    return xhr;
  }
  WrappedXHR.prototype = OX.prototype;
  window.XMLHttpRequest = WrappedXHR;

  // ---- fetch ----
  const of = window.fetch;
  if (of) {
    window.fetch = function (input, init) {
      const url = abs(typeof input === 'string' ? input : (input && input.url) || '');
      const method = (init && init.method) || (input && input.method) || 'GET';
      const p = of.apply(this, arguments);
      if (shouldLog(url)) {
        p.then((res) => {
          const ct = (res.headers && res.headers.get('content-type')) || '';
          if (!/json|text/i.test(ct)) return;
          res.clone().text().then((txt) => {
            let json = null;
            try { json = JSON.parse(txt); } catch (e) {}
            if (json != null) push({ method, url, body: (init && typeof init.body === 'string') ? init.body : '', headers: (init && init.headers) || {}, status: res.status, json, via: 'fetch' });
          }).catch(() => {});
        }).catch(() => {});
      }
      return p;
    };
  }
})();`;

try {
  webFrame.executeJavaScript(INJECT);
} catch {
  /* ignore */
}
