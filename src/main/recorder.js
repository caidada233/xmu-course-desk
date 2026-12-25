'use strict';
const path = require('path');
const { BrowserWindow } = require('electron');
const { BASE, PARTITION, getSession, sleep } = require('./auth');

const CAPTURE_PRELOAD = path.join(__dirname, 'capture-preload.js');
const SKIP_HEADERS = new Set(['cookie', 'authorization', 'content-length', 'host', 'connection', 'origin', 'referer', 'accept-encoding', 'user-agent']);

/** 本次运行期间从页面请求里学到的自定义头部（如 token），仅存内存，不落盘 */
const recentHeaders = new Map();

function cleanHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    if (SKIP_HEADERS.has(k.toLowerCase())) continue;
    out[k] = typeof v === 'string' ? v : String(v);
  }
  return out;
}

function parsePostData(postData) {
  if (!postData) return {};
  const s = String(postData);
  if (s.trim().startsWith('{')) {
    try {
      const v = JSON.parse(s);
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  }
  const out = {};
  try {
    for (const [k, v] of new URLSearchParams(s)) out[k] = v;
  } catch {
    /* ignore */
  }
  return out;
}

/** 直接调用 course 站的 JSON-RPC 接口，自动带上登录会话 cookie */
async function apiCall(params, { timeout = 20000, headers = null } = {}) {
  const ses = getSession();
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    body.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  let timer = null;
  const work = (async () => {
    const res = await ses.fetch(`${BASE}/api`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json, text/plain, */*',
        ...(headers || {}),
      },
      body: body.toString(),
    });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return { status: false, data: null, raw: text.slice(0, 300), httpStatus: res.status };
    }
  })();
  const guard = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: false, error: 'timeout' }), timeout);
  });
  try {
    return await Promise.race([work, guard]);
  } catch (e) {
    return { status: false, error: String(e.message || e) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 回放一条已学到的接口配方（JSON-RPC 或普通 REST 均可） */
async function replayRecipe(recipe, { timeout = 20000 } = {}) {
  const headers = { ...(recipe.headers || {}), ...(recentHeaders.get(recipe.url) || {}) };
  if (recipe.payload && recipe.payload.method) {
    return apiCall(recipe.payload, { headers, timeout });
  }
  const ses = getSession();
  let timer = null;
  const work = (async () => {
    const res = await ses.fetch(recipe.url, {
      method: recipe.httpMethod || 'GET',
      headers: { Accept: 'application/json, text/plain, */*', ...headers },
      body: recipe.body || undefined,
    });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  })();
  const guard = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeout);
  });
  try {
    return await Promise.race([work, guard]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function toRecords(captured) {
  return (captured || [])
    .filter((c) => c && c.json != null)
    .map((c) => {
      const payload = c.body ? parsePostData(c.body) : {};
      const headers = cleanHeaders(c.headers);
      if (payload.method && c.url) recentHeaders.set(c.url, headers);
      return {
        url: c.url,
        httpMethod: c.method || 'GET',
        payload: payload.method ? payload : { body: c.body || '' },
        headers,
        json: c.json,
        ts: Date.now(),
      };
    });
}

async function openCaptureWindow(url, { show, title } = {}) {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    show: !!show,
    title: title || '正在读取教学平台…',
    autoHideMenuBar: true,
    webPreferences: {
      partition: PARTITION,
      preload: CAPTURE_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      paintWhenInitiallyHidden: !show,
    },
  });
  if (url) {
    // lnt 这类 SPA 首次加载要 15-20 秒，且 loadURL 可能长时间不 resolve
    await Promise.race([
      win.loadURL(url).catch(() => {}),
      new Promise((r) => setTimeout(r, 22000)),
    ]).catch(() => {});
  }
  return win;
}

/** 打开页面、等加载、采集页面内拦截到的接口 */
async function recordVisit(url, { ms = 6000, show = false, title = '' } = {}) {
  let win = null;
  try {
    win = await openCaptureWindow(url, { show, title });
    await sleep(ms); // 二次渲染 / 懒加载还会继续发请求
    const captured = await win.webContents.executeJavaScript('window.__xmuCapture || []', true).catch(() => []);
    return { records: toRecords(captured), finalUrl: win.webContents.getURL() };
  } catch (e) {
    return { records: [], finalUrl: '', error: String(e.message || e) };
  } finally {
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch {}
  }
}

/** 交互式录制：窗口交给用户操作，关闭后返回采集结果 */
async function recordInteractive({ url = 'https://lnt.xmu.edu.cn/user/index', title = '学习模式 · 浏览一次即可' } = {}) {
  const win = await openCaptureWindow(url, { show: true, title });
  let captured = [];
  const grab = async () => {
    try {
      const c = await win.webContents.executeJavaScript('window.__xmuCapture || []', true);
      if (Array.isArray(c) && c.length) captured = c;
    } catch {}
  };
  const timer = setInterval(grab, 2500);
  await new Promise((resolve) => win.on('closed', resolve));
  clearInterval(timer);
  return { records: toRecords(captured), finalUrl: url };
}

/**
 * 批量拉取课程学习活动（作业/测试/课件都在这个接口里）
 * GET /api/courses/{id}/activities
 */
async function fetchCourseActivities(courseIds, { concurrency = 5, timeout = 15000 } = {}) {
  const ses = getSession();
  const out = [];
  const queue = [...new Set((courseIds || []).map(String).filter(Boolean))];

  const getOne = async (cid) => {
    let timer = null;
    const work = (async () => {
      const res = await ses.fetch(`https://lnt.xmu.edu.cn/api/courses/${cid}/activities`, {
        headers: { Accept: 'application/json' },
      });
      return JSON.parse(await res.text());
    })();
    const guard = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), timeout);
    });
    try {
      const json = await Promise.race([work, guard]);
      if (json && Array.isArray(json.activities)) {
        out.push({
          url: `https://lnt.xmu.edu.cn/api/courses/${cid}/activities`,
          httpMethod: 'GET',
          payload: {},
          headers: {},
          json,
          ts: Date.now(),
        });
      }
    } catch {
      /* 单门课失败不影响整体 */
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) await getOne(queue.shift());
  });
  await Promise.all(workers);
  return out;
}

/**
 * 读取「我的提交」：GET /api/activities/{作业id}/students/{用户id}/submission_list
 * 返回 Map<activityId, { count, latest:{...} }>
 */
let cachedUserId = 0;
let cachedProfile = null;

async function fetchProfile({ timeout = 6000 } = {}) {
  const ses = getSession();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await ses.fetch('https://lnt.xmu.edu.cn/api/profile', {
      headers: { Accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const j = await res.json();
    if (j && j.id) {
      cachedUserId = Number(j.id);
      cachedProfile = {
        id: Number(j.id),
        name: j.name || '',
        userNo: j.user_no || '',
        department: (j.department && j.department.name) || '',
      };
      return cachedProfile;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function getUserId() {
  if (cachedUserId) return cachedUserId;
  const p = await fetchProfile();
  return p ? p.id : 0;
}

async function fetchSubmissions(activityIds, { concurrency = 6, timeout = 12000 } = {}) {
  const ses = getSession();
  const uid = await getUserId();
  const out = new Map();
  if (!uid) return out;

  const queue = [...new Set((activityIds || []).map(String).filter(Boolean))];
  const getOne = async (aid) => {
    let timer = null;
    const work = (async () => {
      const res = await ses.fetch(`https://lnt.xmu.edu.cn/api/activities/${aid}/students/${uid}/submission_list`, {
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return null;
      return res.json();
    })();
    const guard = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), timeout);
    });
    try {
      const j = await Promise.race([work, guard]);
      if (!j || !Array.isArray(j.list)) return;
      const list = j.list
        .slice()
        .sort((a, b) => String(a.submitted_at || a.created_at || '').localeCompare(String(b.submitted_at || b.created_at || '')));
      const last = list[list.length - 1];
      out.set(aid, {
        count: list.length,
        latest: last
          ? {
              id: last.id,
              submittedAt: last.submitted_at || last.created_at || null,
              score: last.score != null ? last.score : null,
              comment: last.instructor_comment || '',
              scoreAt: last.score_at || null,
              isDraft: !!last.is_draft,
              files: (last.uploads || []).map((u) => ({
                id: u.id || '',
                name: u.name || '',
                size: u.size || 0,
                type: u.type || '',
                key: u.key || '',
                allowDownload: u.allow_download !== false,
              })),
              commentText: last.comment || '',
            }
          : null,
      });
    } catch {
      /* 单条失败不影响整体 */
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) await getOne(queue.shift());
  });
  await Promise.all(workers);
  return out;
}

/**
 * 章节模块：GET /api/courses/{id}/modules
 * 用来把作业/资料归类到「第X章」
 */
async function fetchModules(courseIds, { concurrency = 5, timeout = 12000 } = {}) {
  const ses = getSession();
  const out = [];
  const queue = [...new Set((courseIds || []).map(String).filter(Boolean))];
  const getOne = async (cid) => {
    let timer = null;
    const work = (async () => {
      const res = await ses.fetch(`https://lnt.xmu.edu.cn/api/courses/${cid}/modules`, { headers: { Accept: 'application/json' } });
      if (!res.ok) return null;
      return res.json();
    })();
    const guard = new Promise((r) => {
      timer = setTimeout(() => r(null), timeout);
    });
    try {
      const j = await Promise.race([work, guard]);
      if (j && Array.isArray(j.modules)) out.push({ courseId: cid, modules: j.modules });
    } catch {
      /* ignore */
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) await getOne(queue.shift());
  });
  await Promise.all(workers);
  return out;
}

/** 站内通知：GET /ntf/users/{uid}/notifications */
async function fetchNotifications(limit = 40) {
  const ses = getSession();
  const uid = await getUserId();
  if (!uid) return { list: [], unread: 0 };
  let timer = null;
  const work = (async () => {
    const res = await ses.fetch(
      `https://lnt.xmu.edu.cn/ntf/users/${uid}/notifications?limit=${limit}&additionalFields=unread_count`,
      { headers: { Accept: 'application/json' } }
    );
    if (!res.ok) return null;
    return res.json();
  })();
  const guard = new Promise((r) => {
    timer = setTimeout(() => r(null), 12000);
  });
  try {
    const j = await Promise.race([work, guard]);
    if (timer) clearTimeout(timer);
    return { list: (j && j.notifications) || [], unread: (j && j.unread_count) || 0 };
  } catch {
    return { list: [], unread: 0 };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = {
  fetchProfile,
  fetchModules,
  fetchNotifications,
  fetchSubmissions,
  fetchCourseActivities,
  apiCall,
  replayRecipe,
  recordVisit,
  recordInteractive,
  parsePostData,
  recentHeaders,
  CAPTURE_PRELOAD,
};
