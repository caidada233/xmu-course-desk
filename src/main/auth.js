'use strict';
const { BrowserWindow, session } = require('electron');

const BASE = 'https://course.xmu.edu.cn';
const PARTITION = 'persist:xmu';
const AUTH_URL =
  'https://c-identity.xmu.edu.cn/auth/realms/xmu/protocol/openid-connect/auth' +
  '?client_id=new-menhu&response_type=code&redirect_uri=http%3A%2F%2Fcourse.xmu.edu.cn%2Fapi%2Fcallback&scope=openid&realms=xmu';

function getSession() {
  return session.fromPartition(PARTITION);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 30000, interval = 350) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* ignore */
    }
    await sleep(interval);
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 会话校验：未登录时站点首页有且只有一处「用户登录」入口，登录后变成用户名
 * 这比"cookie 存在"或"URL 跳回来了"可靠得多
 * ------------------------------------------------------------------ */
async function verifyLogin(timeout = 12000) {
  const ses = getSession();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await ses.fetch(`${BASE}/`, {
      cache: 'no-store',
      signal: ctrl.signal,
      headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
    });
    if (!res.ok) return false;
    const html = await res.text();
    return !/>\s*用户登录\s*<\/span>/.test(html);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function isLoggedIn() {
  return verifyLogin();
}

const AUTH_COOKIE_RE = /PHPSESSID|JSESSIONID|SESSION|token/i;

async function hasAuthCookie() {
  const ses = getSession();
  const cookies = (await ses.cookies.get({ domain: 'xmu.edu.cn' })).concat(
    await ses.cookies.get({ domain: '.xmu.edu.cn' })
  );
  return cookies.filter((c) => AUTH_COOKIE_RE.test(c.name)).map((c) => ({ name: c.name, domain: c.domain }));
}

/** 同一时刻只允许一个登录窗口，避免反复点同步叠出多个隐藏窗口 */
let loginInFlight = null;
function performLogin(opts = {}) {
  if (loginInFlight) return loginInFlight;
  loginInFlight = doLogin(opts).finally(() => {
    loginInFlight = null;
  });
  return loginInFlight;
}

/* 页面探针：区分「厦大 CAS 账号登录页」与「Keycloak 表单」，并找验证码/错误提示 */
const PROBE_JS = `(() => {
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
  };
  const q = (sel) => document.querySelector(sel);
  const casForm = q('#pwdFromId');
  const casUser = q('#username');
  const casPass = q('#password');
  const casSubmit = q('#login_submit');
  const casTab = q('#userNameLogin_a');
  const kcUser = q('input[name="username"]');
  const kcPass = q('input[name="password"]');
  const captchaEl = ['#captcha', 'input[name="captcha"]', 'img[src*="captcha" i]', '.captcha-img']
    .map(q)
    .find(vis);
  const errEl = ['.auth_error', '#msg', '.alert-danger', '.alert-error', '.pf-c-form__helper-text.pf-m-error',
    '.kc-feedback-text', '.login-error', '.error-tip', '#input-error', '.layui-layer-content']
    .map(q)
    .find((el) => vis(el) && (el.innerText || '').trim());
  // 兜底：扫页面上"密码/账号 … 错误/不正确/失败"这类短文案
  const errByText = errEl ? '' : ([...document.querySelectorAll('div,span,p,li,em,strong,label')]
    .filter(vis)
    .map((el) => (el.innerText || '').trim())
    .filter((t) => t && t.length < 80 &&
      /(密码|账号|用户名|登录)[^。]{0,10}(错误|不正确|无效|失败|锁定|异常)|验证码[^。]{0,6}(错误|不正确|失效)/.test(t))
    .sort((a, b) => a.length - b.length)[0] || '');
  return {
    url: location.href,
    cas: {
      formVisible: vis(casForm),
      userVisible: vis(casUser),
      passVisible: vis(casPass),
      submitVisible: vis(casSubmit),
      hasTab: !!casTab,
      needTab: !!casTab && !vis(casForm),
    },
    kc: {
      userVisible: vis(kcUser),
      passVisible: vis(kcPass),
      submit: !!q('#kc-login, button[type=submit], input[type=submit]'),
    },
    captcha: !!captchaEl,
    error: errEl ? (errEl.innerText || '').trim().slice(0, 120) : errByText.slice(0, 120),
  };
})()`;

const FILL_JS = (user, pass) => `(() => {
  const setVal = (el, v) => {
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  };
  const u = document.querySelector('#username, input[name="username"]');
  const p = document.querySelector('#password, input[name="password"], input[name="passwordText"]');
  if (!u || !p) return 'no-inputs';
  u.focus();
  setVal(u, ${JSON.stringify(user)});
  p.focus();
  setVal(p, ${JSON.stringify(pass)});
  return 'filled';
})()`;

async function doLogin({ username = '', password = '', visible = false, timeout = 40000 } = {}) {
  const win = new BrowserWindow({
    width: 1080,
    height: 840,
    show: visible,
    title: visible ? '统一身份认证 · 请完成登录' : '统一身份认证',
    autoHideMenuBar: true,
    webPreferences: {
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      paintWhenInitiallyHidden: false,
    },
  });

  const cleanup = () => {
    try {
      if (!win.isDestroyed()) win.destroy();
    } catch {}
  };

  let submittedAt = 0;
  let errorText = '';
  let switchedTab = false;
  let lastUrl = '';
  let probeCache = null;
  let bouncedBack = false;

  win.webContents.on('did-navigate', (_e, url) => {
    if (submittedAt && /ids\.xmu\.edu\.cn\/authserver\/login/.test(url)) bouncedBack = true;
  });

  const probe = async (force = false) => {
    if (win.isDestroyed()) return null;
    const url = win.webContents.getURL();
    if (!force && url === lastUrl && probeCache) return probeCache;
    lastUrl = url;
    probeCache = await win.webContents.executeJavaScript(PROBE_JS, true).catch(() => null);
    return probeCache;
  };

  const step = async () => {
    if (win.isDestroyed()) return { type: 'closed' };
    const url = win.webContents.getURL();

    if (/^https?:\/\/course\.xmu\.edu\.cn/.test(url)) return { type: 'landed', url };

    // 厦大 CAS：真实认证页
    if (/ids\.xmu\.edu\.cn\/authserver\/login/.test(url)) {
      const info = await probe();
      if (!info) return null;
      if (info.error) errorText = info.error;

      // 默认停在扫码登录，需要切到「账号登录」
      if (info.cas.needTab && !visible && !switchedTab) {
        switchedTab = true;
        await win.webContents
          .executeJavaScript(
            `(() => { const a = document.querySelector('#userNameLogin_a'); if (a) { a.click(); return true; } return false; })()`,
            true
          )
          .catch(() => {});
        lastUrl = '';
        await sleep(1500);
        return null;
      }

      if (info.captcha) return { type: 'captcha' };
      if (visible) return null; // 手动模式：等用户自己操作

      if (!info.cas.formVisible || !info.cas.userVisible) return null;

      if (!submittedAt) {
        if (!username || !password) return { type: 'no-credentials' };
        const filled = await win.webContents.executeJavaScript(FILL_JS(username, password), true).catch(() => 'err');
        if (filled !== 'filled') return null;
        await sleep(350);
        // 必须点击真实按钮：CAS 会把密码加密后写入隐藏字段再提交
        await win.webContents
          .executeJavaScript(
            `(() => {
               const btn = document.querySelector('#pwdFromId #login_submit') || document.querySelector('#login_submit');
               if (btn) { btn.click(); return 'btn'; }
               const f = document.querySelector('#pwdFromId');
               if (f) { if (f.requestSubmit) f.requestSubmit(); else f.submit(); return 'form'; }
               return 'none';
             })()`,
            true
          )
          .catch(() => {});
        submittedAt = Date.now();
        lastUrl = '';
        return null;
      }

      if (errorText) return { type: 'error' };
      // 提交完又被送回登录页，说明校验没通过（CAS 失败时会重定向回来）
      if (bouncedBack && Date.now() - submittedAt > 1500) {
        const err = await probe(true).catch(() => null);
        if (err && err.error) errorText = err.error;
        return { type: 'error' };
      }
      if (Date.now() - submittedAt > 10000) return { type: 'stuck' };
      return null;
    }

    // Keycloak 中间页：多数会自动通过，保留原生表单兜底
    if (/c-identity\.xmu\.edu\.cn/.test(url)) {
      const info = await probe();
      if (!info) return null;
      if (info.error) errorText = info.error;
      if (info.captcha) return { type: 'captcha' };
      if (!visible && info.kc.userVisible && !submittedAt && username && password) {
        await win.webContents.executeJavaScript(FILL_JS(username, password), true).catch(() => {});
        await sleep(250);
        await win.webContents
          .executeJavaScript(
            `(() => {
               const b = document.querySelector('#kc-login, button[type=submit], input[type=submit]');
               if (b) { b.click(); return true; }
               return false;
             })()`,
            true
          )
          .catch(() => {});
        submittedAt = Date.now();
        lastUrl = '';
      }
      return null;
    }

    return null;
  };

  try {
    await win.loadURL(AUTH_URL).catch(() => {});
    if (visible) win.show();

    const outcome = await waitFor(step, timeout, 500);

    if (!outcome) {
      cleanup();
      return { ok: false, reason: 'timeout', message: errorText || '登录超时（网络较慢或认证页无响应）。' };
    }
    if (outcome.type === 'closed') {
      cleanup();
      return { ok: false, reason: 'closed', message: '登录窗口已关闭。' };
    }
    if (outcome.type === 'captcha') {
      cleanup();
      return { ok: false, reason: 'captcha', message: '登录需要验证码，请点「打开登录窗口」手动完成一次，之后会自动记住会话。' };
    }
    if (outcome.type === 'error') {
      cleanup();
      return { ok: false, reason: 'bad-credentials', message: errorText || '账号或密码不正确。' };
    }
    if (outcome.type === 'no-credentials') {
      cleanup();
      return { ok: false, reason: 'no-credentials', message: '未填写账号或密码。' };
    }
    if (outcome.type === 'stuck') {
      const info = await probe(true).catch(() => null);
      cleanup();
      return {
        ok: false,
        reason: 'stuck',
        message: (info && info.error) || '已提交但页面没有跳转：多半是账号或密码不正确，也可能需要验证码。',
      };
    }

    // 回到站点后再校验一次，避免把公开首页当成登录成功
    const ok = await waitFor(verifyLogin, 12000, 800);
    if (ok) await saveCookies();
    cleanup();
    if (!ok) {
      return {
        ok: false,
        reason: 'not-authenticated',
        message: '认证流程结束但站点仍显示未登录，多半是账号或密码不正确。请用「打开登录窗口」手动登录确认一次。',
      };
    }
    return { ok: true, reason: 'ok', url: outcome.url };
  } catch (e) {
    cleanup();
    return { ok: false, reason: 'error', message: String(e.message || e) };
  }
}

/** 有界面的登录窗口：验证码 / 二次验证时交给用户 */
async function manualLogin(timeout = 300000) {
  return performLogin({ username: '', password: '', visible: true, timeout });
}

/* ------------------------------------------------------------------ *
 * 会话持久化：平台登录后下发的是 session cookie（无过期时间），
 * 进程重启就丢失，会导致每次启动都要重新登录。这里主动存一份，
 * 启动时按 30 天有效期写回，能显著减少登录次数。
 * ------------------------------------------------------------------ */
const COOKIE_FILE = () => require('path').join(require('../shared/paths').dataDir(), 'session-cookies.json');

async function saveCookies() {
  try {
    const ses = getSession();
    const all = (await ses.cookies.get({})).filter((c) => /xmu\.edu\.cn/.test(c.domain));
    const dump = all.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite,
      expirationDate: c.expirationDate,
    }));
    const fs = require('fs');
    fs.writeFileSync(COOKIE_FILE(), JSON.stringify({ at: Date.now(), cookies: dump }, null, 1), { encoding: 'utf8', mode: 0o600 });
    return dump.length;
  } catch {
    return 0;
  }
}

async function restoreCookies() {
  try {
    const fs = require('fs');
    const file = COOKIE_FILE();
    if (!fs.existsSync(file)) return 0;
    const { at, cookies } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!at || Date.now() - at > 30 * 86400000) return 0; // 超过 30 天不再恢复
    const ses = getSession();
    let n = 0;
    for (const c of cookies || []) {
      try {
        const host = c.domain.replace(/^\./, '');
        await ses.cookies.set({
          url: `https://${host}${c.path || '/'}`,
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path || '/',
          secure: !!c.secure,
          httpOnly: !!c.httpOnly,
          // session cookie 给一个较长的兜底有效期，服务端是否认可是另一回事
          expirationDate: c.expirationDate || Math.floor(Date.now() / 1000) + 30 * 86400,
        });
        n += 1;
      } catch {}
    }
    return n;
  } catch {
    return 0;
  }
}

async function logout() {
  const ses = getSession();
  try {
    await ses.clearStorageData({ storages: ['cookies', 'localstorage', 'sessionstorage', 'cachestorage'] });
  } catch {}
}

module.exports = {
  BASE,
  PARTITION,
  AUTH_URL,
  getSession,
  isLoggedIn,
  verifyLogin,
  hasAuthCookie,
  performLogin,
  manualLogin,
  logout,
  saveCookies,
  restoreCookies,
  sleep,
  waitFor,
};
