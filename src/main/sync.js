'use strict';
const store = require('./store');
const auth = require('./auth');
const { replayRecipe, recordVisit, fetchProfile, fetchCourseActivities, fetchSubmissions, fetchModules, fetchNotifications } = require('./recorder');
const { extract } = require('./normalize');
const cryptoBox = require('./crypto');

const BASE = auth.BASE;
function noticeTypeText(t) {
  const s = String(t || '').toLowerCase();
  if (/homework|assignment/.test(s)) return '作业';
  if (/material|document|file|resource/.test(s)) return '资料';
  if (/score|grade/.test(s)) return '成绩';
  if (/forum|discussion|reply|comment/.test(s)) return '讨论';
  if (/announce|bulletin|notice/.test(s)) return '公告';
  if (/exam|quiz|test/.test(s)) return '测试';
  if (/live|video/.test(s)) return '直播录播';
  if (/activity|content|chapter|module/.test(s)) return '课程动态';
  return '动态';
}

const PORTAL_HOME = 'https://lnt.xmu.edu.cn/user/index';
const PORTAL_COURSES = 'https://lnt.xmu.edu.cn/user/courses';

let running = null;
let progressCb = () => {};

function onProgress(cb) {
  progressCb = cb || (() => {});
}

function emit(stage, message, extra = {}) {
  try {
    progressCb({ stage, message, at: Date.now(), ...extra });
  } catch {}
}

async function ensureLogin({ force = false } = {}) {
  const s = store.getSettings();
  if (!force) {
    // 优先走 ~150ms 的 JSON 接口 /api/profile 验活（顺手拿姓名/院系），失败再回退站点首页校验
    const prof = await fetchProfile({ timeout: 5000 });
    if (prof) {
      store.setSettings({ sessionOkAt: Date.now() });
      store.patchData({ profile: prof });
      return { ok: true, reason: 'profile', profile: prof };
    }
    const alive = await auth.verifyLogin();
    if (alive) {
      store.setSettings({ sessionOkAt: Date.now() });
      return { ok: true, reason: 'session' };
    }
    if (s.sessionOkAt) store.setSettings({ sessionOkAt: 0 });
  }
  if (!s.username || !s.passwordEnc) {
    return { ok: false, reason: 'no-credentials', message: '尚未配置账号密码' };
  }
  if (!s.autoLogin) {
    return {
      ok: false,
      reason: 'manual-login-required',
      message: '自动登录已关闭。请点击「打开登录窗口」完成登录，或重新开启自动登录。',
    };
  }
  let password = '';
  const dec = cryptoBox.decrypt(s.passwordEnc);
  if (!dec) {
    return { ok: false, reason: 'decrypt', message: '密码需要重新输入一次（加密方式已升级），请在设置里重填密码。' };
  }
  password = dec.value;
  if (dec.legacy) store.setSettings({ passwordEnc: cryptoBox.encrypt(password) }); // 旧密文自动迁移
  emit('login', '正在通过统一身份认证登录…');
  const r = await auth.performLogin({ username: s.username, password, visible: false });
  if (r.ok && r.url) {
    store.setSettings({ landingUrl: r.url, sessionOkAt: Date.now() });
  } else {
    store.setSettings({ sessionOkAt: 0 });
  }
  return r;
}

async function replayRecipes(recipes) {
  const valid = (recipes || []).filter(
    (r) =>
      r &&
      (r.url || (r.payload && r.payload.method)) &&
      !/\/api\/user\/resources|\/api\/shared-resource\/classifications/i.test(r.url || '')
  );
  const results = await Promise.all(
    valid.map(async (r) => {
      const json = await replayRecipe(r);
      if (!json) return null;
      return {
        url: r.url || `${BASE}/api`,
        httpMethod: r.httpMethod || 'GET',
        payload: r.payload || { body: r.body || '' },
        headers: r.headers || {},
        json,
        ts: Date.now(),
      };
    })
  );
  return results.filter(Boolean);
}

function mergeFound(a, b) {
  return {
    courses: [...(a.courses || []), ...(b.courses || [])],
    todos: [...(a.todos || []), ...(b.todos || [])],
    files: [...(a.files || []), ...(b.files || [])],
    notices: [...(a.notices || []), ...(b.notices || [])],
    recipes: [...(a.recipes || []), ...(b.recipes || [])],
    unauthorized: !!(a.unauthorized || b.unauthorized),
  };
}

function mergeIntoStore(found, { full = false } = {}) {
  const cur = store.getData();
  // 多个来源（配方回放 + 页面抓取）合并后要去重
  const dedupe = (arr) => {
    const m = new Map();
    for (const it of arr || []) {
      if (!it || it.id === undefined) continue;
      m.set(it.id, { ...(m.get(it.id) || {}), ...it });
    }
    return [...m.values()];
  };
  // 某个类别这次有数据就整体替换（平台返回的是全量快照），没数据则保留旧值
  const pick = (oldArr, newArr) => (newArr && newArr.length ? dedupe(newArr) : oldArr || []);
  // 配方按「method 或 url」归并，同类只留数据量最大的几条，避免回放一堆噪音请求
  const recipeMap = new Map();
  for (const r of [...(cur.recipes || []), ...(found.recipes || [])]) {
    if (!r) continue;
    const key = (r.payload && r.payload.method) || r.url;
    if (!key) continue;
    const prev = recipeMap.get(key);
    if (!prev || (r.count || 0) >= (prev.count || 0)) recipeMap.set(key, r);
  }
  const byKind = {};
  for (const r of recipeMap.values()) (byKind[r.kind || 'other'] = byKind[r.kind || 'other'] || []).push(r);
  const trimmed = Object.values(byKind).flatMap((arr) => arr.sort((a, b) => (b.count || 0) - (a.count || 0)).slice(0, 8));
  const next = {
    profile: cur.profile,
    courses: pick(cur.courses, found.courses),
    // 防退化：作业/课件数量骤减（抓取部分失败）时保留上一次的完整数据
    todos: (() => {
      const next = pick(cur.todos, found.todos);
      const prev = cur.todos || [];
      if (prev.length > 10 && next.length < prev.length / 2) return prev;
      return next;
    })(),
    // 完整扫描过页面时以平台为准（为空就清空），配方回放时保留旧值
    files: full ? dedupe(found.files) : pick(cur.files, found.files),
    notices: pick(cur.notices, found.notices),
    recipes: trimmed.slice(0, 40),
    // 同步日志要跟着数据一起保留，否则每次同步都会把历史清空
    syncLog: cur.syncLog || [],
    updatedAt: Date.now(),
  };
  store.replaceData(next);
  return next;
}

/**
 * 主同步流程
 * mode: 'auto' 只走已学接口（快）；'deep' 额外抓取页面录制（慢，用于首次或纠错）
 */
async function sync({ mode = 'auto', force = false } = {}) {
  if (running) return running;
  running = (async () => {
    const started = Date.now();
    const s = store.getSettings();
    const cur = store.getData();
    try {
      const login = await ensureLogin({ force });
      if (!login.ok) {
        store.appendLog({ ok: false, message: `登录失败：${login.message || login.reason}` });
        emit('error', login.message || '登录失败');
        return { ok: false, stage: 'login', reason: login.reason, message: login.message, needsLogin: true };
      }

      let records = [];
      const recipes = cur.recipes || [];
      if (recipes.length) {
        emit('fetch', `正在同步 ${recipes.length} 个数据接口…`);
        records = await replayRecipes(recipes);
      }

      let found = extract(records);

      const needDeep =
        mode === 'deep' ||
        recipes.length === 0 ||
        (!found.courses.length && !found.todos.length) ||
        found.unauthorized;

      if (needDeep) {
        const settings = store.getSettings();
        const landing = /lnt\.xmu\.edu\.cn/.test(settings.landingUrl || '') ? settings.landingUrl : PORTAL_HOME;

        emit('fetch', '正在读取个人中心（首次较慢，约 20 秒）…');
        const visit = await recordVisit(landing, { ms: 5000, show: false, title: '正在读取个人中心' });
        if (/c-identity\.xmu\.edu\.cn|ids\.xmu\.edu\.cn/.test(visit.finalUrl || '')) found.unauthorized = true;
        let deep = extract(visit.records);

        // 待办在首页，课程/课件在「我的课程」，缺失时再补一页
        if (!deep.courses.length || !deep.todos.length) {
          emit('fetch', '正在读取我的课程…');
          const v2 = await recordVisit(PORTAL_COURSES, { ms: 5000, show: false, title: '正在读取我的课程' });
          const d2 = extract(v2.records);
          deep = {
            courses: [...deep.courses, ...d2.courses],
            todos: [...deep.todos, ...d2.todos],
            files: [...deep.files, ...d2.files],
            notices: [...deep.notices, ...d2.notices],
            recipes: [...(deep.recipes || []), ...(d2.recipes || [])],
            unauthorized: deep.unauthorized || d2.unauthorized,
          };
        }

        // 课件仍为空时，退回「我的资源」兜底
        if (!deep.files.length) {
          emit('fetch', '正在读取我的资源…');
          const v3 = await recordVisit('https://lnt.xmu.edu.cn/user/resources/files#/', { ms: 5000, show: false, title: '正在读取我的资源' });
          const d3 = extract(v3.records);
          deep = {
            ...deep,
            files: [...deep.files, ...d3.files],
            notices: [...deep.notices, ...d3.notices],
            recipes: [...(deep.recipes || []), ...(d3.recipes || [])],
          };
        }

        found = {
          courses: [...found.courses, ...deep.courses],
          todos: [...found.todos, ...deep.todos],
          files: [...found.files, ...deep.files],
          notices: [...found.notices, ...deep.notices],
          recipes: [...(found.recipes || []), ...(deep.recipes || [])],
          unauthorized: found.unauthorized || deep.unauthorized,
        };
      }

      // 并行拉取：课程活动 + 章节模块 + 站内通知（大幅压缩网络往返时间）
      const actCourses = [...new Set([...(found.courses || []), ...(cur.courses || [])].map((c) => c.id).filter(Boolean))];
      if (actCourses.length) {
        emit('fetch', `正在并行同步 ${actCourses.length} 门课程的作业、章节与通知…`);
      }
      const [actRecs, mods, ntf] = await Promise.all([
        actCourses.length ? fetchCourseActivities(actCourses, { concurrency: 8 }) : Promise.resolve([]),
        actCourses.length ? fetchModules(actCourses, { concurrency: 8 }).catch(() => []) : Promise.resolve([]),
        !found.unauthorized ? fetchNotifications(50).catch(() => ({ list: [], unread: 0 })) : Promise.resolve({ list: [], unread: 0 }),
      ]);

      if (actRecs.length) {
        const actFound = extract(actRecs);
        const nm = new Map([...(found.courses || []), ...(cur.courses || [])].map((c) => [String(c.id), c.name]));
        for (const t of actFound.todos) if (!t.courseName) t.courseName = nm.get(String(t.courseId)) || '';
        for (const f of actFound.files) if (!f.courseName) f.courseName = nm.get(String(f.courseId)) || '';
        found = mergeFound(found, actFound);
      }

      if (mods && mods.length) {
        const modName = new Map();
        for (const c of mods) for (const m of c.modules || []) modName.set(`${c.courseId}-${m.id}`, m.name || '');
        for (const t of found.todos) {
          const mid = (t.raw || {}).module_id;
          if (mid) t.moduleName = modName.get(`${t.courseId}-${mid}`) || t.moduleName || '';
        }
        for (const f of found.files) {
          const mid = (f.raw || {}).module_id;
          if (mid) f.moduleName = modName.get(`${f.courseId}-${mid}`) || f.moduleName || '';
        }
      }

      // 增量同步「我的提交记录」：历史已截止且已出分的老作业直接复用缓存，只查待交/未出分/近期变更项
      const prevTodoById = new Map((cur.todos || []).map((t) => [String(t.id), t]));
      for (const t of found.todos) {
        const prev = prevTodoById.get(String(t.id));
        if (prev && prev.submission) {
          t.submission = prev.submission;
          t.submitted = prev.submission.count > 0;
        }
      }

      const hwItems = found.todos.filter((t) => t.raw && t.raw.id && /作业|测试|考试|测验|练习/.test(t.type || ''));
      const needSubFetch = hwItems.filter((t) => {
        if (mode === 'deep') return true;
        const prev = prevTodoById.get(String(t.id));
        const sub = prev && prev.submission;
        if (!sub) return true;
        // 仍在进行中 / 未截止
        if (!t.done) return true;
        // 截止不足 10 天（可能有补交或刚批改）
        if (!t.dueAt || Date.now() - t.dueAt < 10 * 86400000) return true;
        // 旧版 v2.0 缓存的提交附件缺少下载凭证 id，自动补抓升级一次
        if (sub.latest && Array.isArray(sub.latest.files) && sub.latest.files.some((f) => !f.id)) return true;
        // 已交但尚未出分，持续跟踪老师批阅结果
        if (sub.count > 0 && (!sub.latest || sub.latest.score == null)) return true;
        // 活动更新时间变化
        if (prev && prev.updatedAt && t.updatedAt && prev.updatedAt !== t.updatedAt) return true;
        return false;
      });

      if (needSubFetch.length && !found.unauthorized) {
        emit('fetch', `正在同步 ${needSubFetch.length} 项活跃作业的提交与批改状态…`);
        const subs = await fetchSubmissions(needSubFetch.map((t) => t.raw.id), { concurrency: 10 });
        for (const t of found.todos) {
          const sub = subs.get(String((t.raw || {}).id || ''));
          if (sub) {
            t.submission = sub;
            t.submitted = sub.count > 0;
          }
        }
      }

      // 站内通知
      if (!found.unauthorized && ntf && ntf.list && ntf.list.length) {
        found.notices = ntf.list.map((n) => {
          const p = n.payload || {};
          const files = (p.uploads || []).map((u) => ({
            id: u.id || '',
            name: u.name || u.file_name || '',
            size: u.size || u.file_size || 0,
          }));
          return {
            id: String(n.id),
            title: p.activity_title || p.title || p.course_name || '通知',
            courseName: p.course_name || '',
            courseId: String(p.course_id || ''),
            type: n.type || '',
            typeText: noticeTypeText(n.type),
            time: n.timestamp || null,
            unread: !!n.unread,
            body: p.body || p.content || '',
            files,
            url: p.activity_id
              ? `https://lnt.xmu.edu.cn/course/${p.course_id}/learning-activity#/${p.activity_id}`
              : '',
            raw: null,
          };
        });
        found.noticeUnread = ntf.unread;
      }

      if (found.unauthorized) {
        emit('login', '会话已过期，正在重新登录…');
        const relogin = await ensureLogin({ force: true });
        if (!relogin.ok) {
          store.appendLog({ ok: false, message: `登录失败：${relogin.message || relogin.reason}` });
          emit('error', relogin.message || '登录失败');
          return {
            ok: false,
            stage: 'login',
            reason: relogin.reason,
            message: relogin.message,
            needsLogin: true,
          };
        }
        const visit = await recordVisit(PORTAL_HOME, { ms: 5000 });
        const again = extract([...records, ...visit.records]);
        found = {
          ...again,
          recipes: [...(found.recipes || []), ...(again.recipes || [])],
          unauthorized: false,
        };
      }

      const total = found.courses.length + found.todos.length + found.files.length + found.notices.length;
      if (!total) {
        store.appendLog({ ok: false, message: '未解析到数据，可能需要浏览一次页面进行学习' });
        emit('empty', '未解析到数据');
        return { ok: false, stage: 'empty', needsLearning: true, message: '未能解析数据，请使用「学习模式」浏览一次平台。' };
      }

      const next = mergeIntoStore(found, { full: needDeep });
      const cost = Date.now() - started;
      store.appendLog({
        ok: true,
        message: `同步完成：${next.courses.length} 门课程 / ${next.todos.length} 项待办 / ${next.files.length} 个课件`,
        cost,
      });
      emit('done', '同步完成', { cost });
      return {
        ok: true,
        stats: {
          courses: next.courses.length,
          todos: next.todos.filter((t) => !t.done).length,
          files: next.files.length,
          notices: next.notices.length,
        },
        cost,
      };
    } catch (e) {
      store.appendLog({ ok: false, message: `同步异常：${e.message}` });
      emit('error', String(e.message || e));
      return { ok: false, stage: 'error', message: String(e.message || e) };
    } finally {
      running = null;
    }
  })();

  // 整体看门狗：防止某一步卡死导致界面一直转圈
  let timer = null;
  const guard = new Promise((resolve) => {
    timer = setTimeout(
      () => resolve({ ok: false, stage: 'timeout', message: '同步超过 120 秒仍未完成，请检查网络后重试。' }),
      120000
    );
  });
  const out = await Promise.race([running, guard]);
  if (timer) clearTimeout(timer);
  return out;
}

/** 学习模式：打开平台窗口让用户浏览，关闭后解析全部接口数据 */
async function learn({ pages } = {}) {
  const { recordInteractive } = require('./recorder');
  const login = await auth.isLoggedIn();
  if (!login) {
    const r = await ensureLogin({});
    if (!r.ok) return { ok: false, needsLogin: true, message: r.message || '请先登录' };
  }
  emit('learn', '请在打开的窗口中浏览「我的课程」「待办」「课件」，完成后关闭窗口');
  const { records } = await recordInteractive({
    url: pages || PORTAL_HOME,
    title: '学习模式 · 浏览一次后关闭窗口即可',
  });
  const found = extract(records || []);
  const total = found.courses.length + found.todos.length + found.files.length + found.notices.length;
  if (!total) {
    return { ok: false, message: '没有捕获到有效数据，请在窗口内进入「我的课程」或「待办」页面后再关闭。', captured: records.length };
  }
  const next = mergeIntoStore(found, { full: true });
  emit('done', '学习完成');
  return {
    ok: true,
    captured: (records || []).length,
    stats: { courses: next.courses.length, todos: next.todos.length, files: next.files.length },
  };
}

module.exports = { sync, learn, ensureLogin, onProgress };
