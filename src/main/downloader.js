'use strict';
/**
 * 课件 / 作业附件下载与预览引擎 (v3.0)
 * - 支持多选批量队列、并发控制、实时网速、自动重试与失败项一键重下
 * - 提前识别 allow_download === false（批量自动跳过，不刷 403 错误）
 * - 提供富文本题干清洗、登录态题图 URL 重写与 PDF 题单本地缓存预览
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, shell, net } = require('electron');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');

const { dataDir, files: dataFiles } = require('../shared/paths');
const store = require('./store');
const auth = require('./auth');
const { fetchProfile, fetchSubmissions } = require('./recorder');

const LNT = 'https://lnt.xmu.edu.cn';
const CONCURRENCY = 4;
const IDLE_MS = 60000;
const HEAD_MS = 35000;
const MAX_RETRY = 2;

let loginKeeper = async () => ({ ok: false });
let onEvent = () => {};

function setLoginKeeper(fn) {
  if (typeof fn === 'function') loginKeeper = fn;
}
function setListener(fn) {
  if (typeof fn === 'function') onEvent = fn;
}

/* ---------------- 目录与清单 ---------------- */
function rootDir() {
  const s = store.getSettings();
  if (s.downloadDir && fs.existsSync(s.downloadDir)) return s.downloadDir;
  return path.join(app.getPath('documents'), '厦大课程助手');
}

function mediaCacheDir() {
  const d = path.join(dataDir(), 'media-cache');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function subDirOf(kind, courseName) {
  const bucket = kind === 'mine' ? '我的提交' : kind === 'teacher' ? '作业附件' : kind === 'answer' ? '作业答案' : '课件';
  const course = safeName(courseName || '未分类课程');
  return path.join(rootDir(), bucket, course);
}

/* ---------------- 作业答案智能识别与匹配 ---------------- */
const CN_NUM = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function parseCnOrInt(s) {
  if (!s) return null;
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  if (s === '十') return 10;
  const m = s.match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/);
  if (m) return (m[1] ? CN_NUM[m[1]] : 1) * 10 + (m[2] ? CN_NUM[m[2]] : 0);
  if (s.length === 1 && s in CN_NUM) return CN_NUM[s];
  return null;
}

function isAnswerFile(f) {
  if (!f || f.type === 'page' || !f.uploadId) return false;
  const txt = `${f.title || ''} ${f.chapter || ''}`;
  if (/(答案|解答|解析|标答|参考答|参考解|\banswers?\b|\bsolutions?\b)/i.test(txt)) return true;
  if (/参考/.test(txt) && !/(参考书|参考文献|参考教材|参考资料|参考阅读)/.test(txt)) return true;
  return false;
}

function extractOrdinals(text) {
  const s = String(text || '');
  const out = { times: new Set(), chapters: new Set() };
  const add = (set, raw) => {
    const n = parseCnOrInt(raw);
    if (n != null && n > 0 && n < 200) set.add(n);
  };
  for (const m of s.matchAll(/第\s*(\d+|[一二两三四五六七八九十]+)\s*(?:次|周|讲|课|套|套题|次作业|次练习)/g)) add(out.times, m[1]);
  for (const m of s.matchAll(/(?:作业|练习|习题|实验|测验|hw|homework|lab|ex)\s*[-_#]?\s*(\d+)/gi)) add(out.times, m[1]);
  for (const m of s.matchAll(/第\s*(\d+|[一二两三四五六七八九十]+)\s*(?:章|单元|节)/g)) add(out.chapters, m[1]);
  for (const m of s.matchAll(/(?:chap(?:ter)?|ch)\.?\s*0*(\d+)/gi)) add(out.chapters, m[1]);
  return out;
}

function setsIntersect(a, b) {
  for (const x of a) if (b.has(x)) return true;
  return false;
}

function matchAnswerFilesForTodo(todo, allFiles) {
  if (!todo) return [];
  const cid = String(todo.courseId || '');
  const candidates = (allFiles || []).filter((f) => String(f.courseId || '') === cid && isAnswerFile(f));
  if (!candidates.length) return [];
  const tOrd = extractOrdinals(`${todo.title || ''} ${todo.moduleName || ''}`);
  const tMod = String(todo.moduleName || '').trim();
  const matched = [];
  for (const f of candidates) {
    const fOrd = extractOrdinals(`${f.title || ''} ${f.chapter || ''} ${f.moduleName || ''}`);
    // 1. 精确次序匹配（如 第17次作业 ↔ 第17次作业参考解答.pdf）
    if (tOrd.times.size && fOrd.times.size) {
      if (setsIntersect(tOrd.times, fOrd.times)) matched.push(f);
      continue;
    }
    // 2. 章节精确匹配（当无冲突次序号时）
    if (tOrd.chapters.size && fOrd.chapters.size && setsIntersect(tOrd.chapters, fOrd.chapters)) {
      matched.push(f);
      continue;
    }
    // 3. 同章节模块名匹配（且答案文件未标明其他次序号）
    const fMod = String(f.moduleName || '').trim();
    if (tMod && fMod && tMod === fMod && !fOrd.times.size) {
      matched.push(f);
    }
  }
  return matched;
}

function safeName(name, fallback = '文件') {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

function targetPath(dir, name, size) {
  fs.mkdirSync(dir, { recursive: true });
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  for (let i = 0; i < 200; i += 1) {
    const candidate = path.join(dir, i ? `${base} (${i})${ext}` : `${base}${ext}`);
    try {
      const st = fs.statSync(candidate);
      if (st.isFile() && size && st.size === Number(size)) return { path: candidate, exists: true };
    } catch {
      return { path: candidate, exists: false };
    }
  }
  return { path: path.join(dir, `${base}-${Date.now()}${ext}`), exists: false };
}

let manifest = null;
function readManifest() {
  if (manifest) return manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(dataFiles.downloads(), 'utf8'));
  } catch {
    manifest = {};
  }
  return manifest;
}
let saveTimer = null;
function saveManifest() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(dataFiles.downloads()), { recursive: true });
      fs.writeFileSync(dataFiles.downloads(), JSON.stringify(manifest, null, 2), 'utf8');
    } catch {}
  }, 250);
}
function record(key, item) {
  readManifest()[key] = item;
  saveManifest();
}

function publicManifest() {
  const out = {};
  for (const [k, v] of Object.entries(readManifest())) {
    if (v && v.path && fs.existsSync(v.path)) out[k] = v;
  }
  return out;
}

/* ---------------- 引用解析 ---------------- */
function resolve(ref) {
  if (!ref) return null;
  const d = store.getData();
  const kind = ref.kind === 'teacher' || ref.kind === 'mine' ? ref.kind : 'file';
  if (kind === 'file') {
    const f = (d.files || []).find((x) => String(x.id) === String(ref.id));
    const raw = (f && f.raw) || {};
    const uploadId = (f && f.uploadId) || raw.id;
    if (!f || !uploadId || f.type === 'page') return null;
    const allowDownload = f.allowDownload !== undefined ? !!f.allowDownload : raw.allow_download !== false;
    return {
      ref: { kind: 'file', id: f.id },
      key: `file:${f.id}`,
      uploadId,
      activityId: f.activityId || '',
      name: raw.name || f.title,
      size: Number(raw.size || f.sizeBytes) || 0,
      ext: (f.type || path.extname(raw.name || f.title || '').slice(1) || '').toLowerCase(),
      allowDownload,
      canPreview: !!f.canPreview,
      url: f.url || (f.courseId ? `${LNT}/course/${f.courseId}#/` : ''),
      courseId: f.courseId,
      courseName: f.courseName,
      kind,
    };
  }
  const t = (d.todos || []).find((x) => String(x.id) === String(ref.id));
  if (!t) return null;
  const list =
    kind === 'mine'
      ? ((t.submission || {}).latest || {}).files || []
      : (t.raw && Array.isArray(t.raw.uploads) ? t.raw.uploads : []);
  const idx = Number(ref.idx) || 0;
  const u = list[idx];
  if (!u || !u.id) return null;
  const allowDownload = u.allowDownload !== undefined ? !!u.allowDownload : u.allow_download !== false;
  return {
    ref: { kind, id: t.id, idx },
    key: `${kind}:${t.id}:${idx}`,
    uploadId: u.id,
    activityId: t.activityId || (t.raw && t.raw.id) || '',
    name: u.name || '附件',
    size: Number(u.size) || 0,
    ext: (path.extname(u.name || '').slice(1) || u.type || '').toLowerCase(),
    allowDownload,
    canPreview: !!(u.allow_private_wps_office_view || u.allow_aliyun_office_view || /^(pdf|png|jpe?g|gif|webp|svg|txt)$/i.test(path.extname(u.name || '').slice(1))),
    url: t.url || '',
    courseId: t.courseId,
    courseName: t.courseName,
    kind,
  };
}

/* ---------------- 底层请求（绕开 fetch 的响应头 ByteString 校验） ---------------- */
/**
 * 平台文件存储会在 Content-Disposition 里直接返回未编码的中文文件名，
 * session.fetch() 把响应头转为 WHATWG Headers 时会抛
 * "Cannot convert argument to a ByteString"，且该异常发生在事件回调里无法 try/catch。
 * 这里改用 net.request 直接读取原始响应头与响应流。
 */
function rawRequest(url, { headers = {}, signal, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let resRef = null;
    let req;
    try {
      req = net.request({ method, url, session: auth.getSession(), useSessionCookies: true, redirect: 'follow' });
    } catch (e) {
      reject(e);
      return;
    }
    for (const [k, v] of Object.entries(headers || {})) {
      try {
        req.setHeader(k, String(v));
      } catch {}
    }
    const abortErr = () => {
      const e = new Error('aborted');
      e.name = 'AbortError';
      return e;
    };
    const onAbort = () => {
      try {
        req.abort();
      } catch {}
      if (resRef) {
        try {
          resRef.destroy(abortErr());
        } catch {}
      }
      if (!settled) {
        settled = true;
        reject(abortErr());
      }
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('response', (res) => {
      resRef = res;
      const h = {};
      for (const [k, v] of Object.entries(res.headers || {})) {
        h[String(k).toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
      }
      if (!settled) {
        settled = true;
        resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, headers: h, stream: res });
      }
    });
    req.on('error', (e) => {
      if (!settled) {
        settled = true;
        reject(e);
      }
    });
    req.end();
  });
}

async function readAll(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

/* ---------------- 单个文件流式下载 ---------------- */
function toReadable(body) {
  if (!body) return Readable.from([]);
  try {
    return Readable.fromWeb(body);
  } catch {
    return Readable.from(body);
  }
}

function headGuard(promise, ms, ctrl) {
  let timer = null;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctrl.timedOut = true;
      try {
        ctrl.abort();
      } catch {}
      const e = new Error('服务器响应超时');
      e.name = 'TimeoutError';
      e.code = 'timeout';
      reject(e);
    }, ms);
  });
  promise.catch(() => {});
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

async function fetchBlob(item, ctrl, onBytes) {
  const signal = ctrl.signal;
  const ses = auth.getSession();
  const url = `${LNT}/api/uploads/${item.uploadId}/blob`;
  const headers = {
    Accept: 'application/octet-stream,*/*',
    Origin: LNT,
    Referer: item.courseId ? `${LNT}/course/${item.courseId}/learning-activity` : `${LNT}/user/index`,
  };

  let idle = null;
  const arm = (ms) => {
    if (idle) clearTimeout(idle);
    ctrl.timedOut = false;
    idle = setTimeout(() => {
      ctrl.timedOut = true;
      ctrl.abort();
    }, ms);
  };
  const disarm = () => {
    if (idle) clearTimeout(idle);
    idle = null;
  };

  const dir = item.customDir || subDirOf(item.kind, item.courseName);
  const known = readManifest()[item.key];
  if (known && known.path && fs.existsSync(known.path) && (!item.size || Number(known.bytes) === Number(item.size))) {
    if (item.customDir && path.resolve(path.dirname(known.path)) !== path.resolve(dir)) {
      const destCopy = targetPath(dir, safeName(item.name, `${item.uploadId}`), item.size);
      if (!destCopy.exists) {
        try {
          fs.copyFileSync(known.path, destCopy.path);
        } catch {}
      }
      onBytes({ received: Number(known.bytes) || 0, total: Number(known.bytes) || 0, speed: 0, path: destCopy.path, skipped: true });
      return { path: destCopy.path, bytes: Number(known.bytes) || 0, skipped: true };
    }
    onBytes({ received: Number(known.bytes) || 0, total: Number(known.bytes) || 0, speed: 0, path: known.path, skipped: true });
    return { path: known.path, bytes: Number(known.bytes) || 0, skipped: true };
  }
  const dest = targetPath(dir, safeName(item.name, `${item.uploadId}`), item.size);
  if (dest.exists) {
    onBytes({ received: Number(item.size) || 0, total: Number(item.size) || 0, speed: 0, path: dest.path, skipped: true });
    return { path: dest.path, bytes: Number(item.size) || 0, skipped: true };
  }

  const res = await headGuard(rawRequest(url, { headers, signal }), HEAD_MS, ctrl);

  if (res.status === 401 || (res.status >= 300 && res.status < 400)) {
    try {
      res.stream.resume();
    } catch {}
    const e = new Error('登录态已失效');
    e.code = 'login';
    throw e;
  }
  if (!res.ok) {
    let msg = '';
    arm(HEAD_MS);
    try {
      msg = String(JSON.parse((await readAll(res.stream)).toString('utf8')).message || '');
    } catch {}
    disarm();
    const e = new Error(res.status === 403 ? '老师未开放该文件下载（可点在线预览）' : msg || `下载失败（HTTP ${res.status}）`);
    e.code = res.status === 403 ? 'forbidden' : 'http';
    e.status = res.status;
    throw e;
  }

  const ct = String(res.headers['content-type'] || '');
  if (/text\/html/i.test(ct) && item.ext !== 'html') {
    try {
      res.stream.resume();
    } catch {}
    const e = new Error('登录会话已过期，返回了登录页');
    e.code = 'login';
    throw e;
  }

  const total = Number(res.headers['content-length']) || Number(item.size) || 0;
  const tmp = `${dest.path}.${process.pid}.part`;
  let received = 0;
  let winBytes = 0;
  let winStart = Date.now();
  let speed = 0;

  const counter = new Transform({
    transform(chunk, _enc, cb) {
      received += chunk.length;
      winBytes += chunk.length;
      const now = Date.now();
      const dt = now - winStart;
      if (dt >= 400) {
        speed = Math.round((winBytes * 1000) / dt);
        winBytes = 0;
        winStart = now;
      }
      arm(IDLE_MS);
      onBytes({ received, total, speed, path: dest.path });
      cb(null, chunk);
    },
  });

  try {
    arm(IDLE_MS);
    await pipeline(res.stream, counter, fs.createWriteStream(tmp));
    fs.renameSync(tmp, dest.path);
    return { path: dest.path, bytes: received, total };
  } catch (e) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {}
    if (e && e.name === 'AbortError') {
      if (ctrl.timedOut) {
        const err = new Error('服务器传输超时');
        err.code = 'timeout';
        throw err;
      }
      const err = new Error('已取消');
      err.code = 'canceled';
      throw err;
    }
    throw e;
  } finally {
    disarm();
  }
}

/* ---------------- 任务队列与失败管理 ---------------- */
const signalObj = new Map();
const runningKeys = new Set();
const failedItems = new Map(); // key -> { ref, name, courseName, code, message, at }
const batches = new Map();
let batchSeq = 0;

function emit(payload) {
  try {
    onEvent(payload);
  } catch {}
}

async function runOne(item, attempt = 0) {
  if (runningKeys.has(item.key)) return { ok: false, dup: true, key: item.key };
  runningKeys.add(item.key);
  const ctrl = new AbortController();
  signalObj.set(item.key, ctrl);
  let lastAt = 0;
  const onBytes = (p) => {
    const now = Date.now();
    if (p.received < p.total && now - lastAt < 160) return;
    lastAt = now;
    emit({
      key: item.key,
      name: item.name,
      courseName: item.courseName,
      state: 'progress',
      received: p.received,
      total: p.total || item.size,
      speed: p.speed || 0,
    });
  };

  if (attempt === 0) {
    emit({ key: item.key, name: item.name, courseName: item.courseName, state: 'start', total: Number(item.size) || 0 });
  }
  try {
    const r = await fetchBlob(item, ctrl, onBytes);
    failedItems.delete(item.key);
    record(item.key, {
      name: item.name,
      courseName: item.courseName,
      path: r.path,
      bytes: r.bytes || Number(item.size) || 0,
      at: Date.now(),
    });
    emit({
      key: item.key,
      name: item.name,
      courseName: item.courseName,
      state: r.skipped ? 'exists' : 'done',
      path: r.path,
      bytes: r.bytes,
      total: r.total || Number(item.size) || 0,
    });
    return { ok: true, key: item.key, path: r.path, skipped: !!r.skipped };
  } catch (e) {
    const aborted = e && e.name === 'AbortError';
    const code = aborted ? (ctrl.timedOut ? 'timeout' : 'canceled') : (e && e.code) || 'error';
    const message = aborted ? (ctrl.timedOut ? '服务器响应超时' : '已取消') : String((e && e.message) || e);

    runningKeys.delete(item.key);
    signalObj.delete(item.key);

    if (code === 'login' && attempt < 1) {
      const re = await loginKeeper();
      if (re && re.ok) return runOne(item, attempt + 1);
    }
    if ((code === 'timeout' || code === 'error' || (code === 'http' && e.status >= 500)) && attempt < MAX_RETRY) {
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      return runOne(item, attempt + 1);
    }

    if (code !== 'canceled') {
      failedItems.set(item.key, {
        key: item.key,
        ref: item.ref,
        name: item.name,
        courseName: item.courseName,
        code,
        message,
        url: item.url,
        at: Date.now(),
      });
    }
    emit({ key: item.key, name: item.name, courseName: item.courseName, state: 'error', code, message, url: item.url });
    return { ok: false, key: item.key, code, message, path: '' };
  } finally {
    runningKeys.delete(item.key);
    signalObj.delete(item.key);
  }
}

/**
 * 排队下载
 * opts.skipForbidden: 批量下载默认跳过 allowDownload === false 的文件，避免无谓的 403 轰炸
 * opts.onlyUndownloaded: 仅下载本地尚未保存的文件
 */
async function enqueue(refs, opts = {}) {
  const input = Array.isArray(refs) ? refs : [refs];
  const isBatch = input.length > 1 || !!opts.isBatch;
  const skipForbidden = opts.skipForbidden !== undefined ? !!opts.skipForbidden : isBatch;
  const onlyUndownloaded = !!opts.onlyUndownloaded;

  const resolved = input.map((r) => resolve(r)).filter(Boolean);
  const missing = input.length - resolved.length;

  let skippedForbidden = 0;
  let skippedExisting = 0;
  const curManifest = publicManifest();

  const list = resolved.filter((it) => {
    if (skipForbidden && !it.allowDownload) {
      skippedForbidden += 1;
      return false;
    }
    if (onlyUndownloaded && curManifest[it.key]) {
      skippedExisting += 1;
      return false;
    }
    return true;
  });

  if (!list.length) {
    if (skippedExisting > 0 && skippedForbidden === 0) {
      return { ok: true, total: 0, done: 0, failed: 0, skippedExisting, skippedForbidden, message: `所选 ${skippedExisting} 个文件均已在本地，无需重复下载` };
    }
    if (skippedForbidden > 0) {
      return {
        ok: false,
        code: 'all-forbidden',
        skippedForbidden,
        skippedExisting,
        message: skippedExisting
          ? `其余 ${skippedExisting} 个已下载，剩余 ${skippedForbidden} 个老师未开放下载（可点击在线预览）`
          : `所选 ${skippedForbidden} 个文件老师均未开放下载，请点击「在线预览」查看`,
      };
    }
    return { ok: false, message: '没有找到可下载的文件，请先同步一次', missing };
  }

  const batchId = `b${++batchSeq}`;
  const job = { batchId, items: list, total: list.length, done: 0, failed: 0, skipped: 0, canceled: false, skippedForbidden, skippedExisting };
  batches.set(batchId, job);

  emit({
    state: 'batch',
    batchId,
    total: list.length,
    skippedForbidden,
    skippedExisting,
    items: list.map((x) => ({ key: x.key, name: x.name, courseName: x.courseName, size: x.size })),
    message: `开始下载 ${list.length} 个文件${skippedForbidden ? `（已跳过 ${skippedForbidden} 个仅预览课件）` : ''}`,
  });

  const queue = list.slice();
  const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length && !job.canceled) {
      const item = queue.shift();
      const r = await runOne(item);
      if (r.ok) {
        job.done += 1;
        if (r.skipped) job.skipped += 1;
      } else if (!r.dup && r.code !== 'canceled') {
        job.failed += 1;
      }
    }
  });
  await Promise.all(workers);
  const left = job.canceled ? queue.length : 0;
  batches.delete(batchId);

  const parts = [`完成 ${job.done} 个`];
  if (job.failed) parts.push(`失败 ${job.failed} 个`);
  if (skippedForbidden) parts.push(`跳过仅预览 ${skippedForbidden} 个`);
  const summary = left ? `已停止，已完成 ${job.done} / ${list.length} 个` : parts.join('，');

  emit({
    state: 'batchEnd',
    batchId,
    total: list.length,
    done: job.done,
    failed: job.failed,
    skipped: left,
    skippedForbidden,
    failedList: [...failedItems.values()].slice(-20),
    message: summary,
  });
  return {
    ok: true,
    batchId,
    total: list.length,
    done: job.done,
    failed: job.failed,
    missing,
    skippedForbidden,
    skippedExisting,
    path: list.length === 1 && job.done === 1 ? (readManifest()[list[0].key] || {}).path || '' : '',
  };
}

async function retryFailed() {
  const refs = [...failedItems.values()]
    .filter((f) => f.code !== 'forbidden' && f.ref)
    .map((f) => f.ref);
  if (!refs.length) return { ok: false, message: '没有可重试的失败项（老师关闭下载的文件需使用在线预览）' };
  for (const f of [...failedItems.values()]) {
    if (f.code !== 'forbidden') failedItems.delete(f.key);
  }
  return enqueue(refs, { skipForbidden: true });
}

function clearFailed() {
  failedItems.clear();
  return { ok: true };
}

function getQueueState() {
  return {
    running: [...runningKeys],
    failed: [...failedItems.values()],
    batches: [...batches.values()].map((b) => ({
      batchId: b.batchId,
      total: b.total,
      done: b.done,
      failed: b.failed,
    })),
  };
}

function cancel({ batchId = '', key = '' } = {}) {
  if (batchId) {
    const job = batches.get(batchId);
    if (job) {
      job.canceled = true;
      for (const item of job.items) abortKey(item.key);
      return { ok: true, stopped: job.items.length };
    }
  }
  if (key) abortKey(key);
  return { ok: true };
}

function abortKey(key) {
  const ctrl = signalObj.get(key);
  if (ctrl) ctrl.abort();
}

/* ---------------- 富文本清洗与作业详情 ---------------- */
/**
 * 安全保留作业题干的排版、表格、数学公式文本与 <img> 题图，
 * 同时把需要登录 Cookie 的 lnt.xmu.edu.cn 图片重写到自定义协议 xmu-media://lnt/...
 */
function sanitizeRichHtml(rawHtml) {
  let s = String(rawHtml || '').trim();
  if (!s) return '';

  // 移除危险容器标签及其内容
  s = s.replace(/<(script|style|iframe|object|embed|applet|form|meta|link)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  s = s.replace(/<(script|style|iframe|object|embed|applet|form|meta|link|input|button|textarea)\b[^>]*\/?>/gi, '');

  const ALLOWED = new Set([
    'p', 'div', 'span', 'br', 'hr', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'mark',
    'sub', 'sup', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
    'img', 'a', 'figure', 'figcaption',
  ]);

  s = s.replace(/<\/?([a-zA-Z0-9]+)\b([^>]*)>/g, (full, tagRaw, attrsRaw) => {
    const tag = tagRaw.toLowerCase();
    if (!ALLOWED.has(tag)) return '';
    if (full.startsWith('</')) return `</${tag}>`;

    if (tag === 'br' || tag === 'hr') return `<${tag} />`;

    const safeAttrs = [];
    const attrRe = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
    let m;
    while ((m = attrRe.exec(attrsRaw || ''))) {
      const k = m[1].toLowerCase();
      const v = (m[2] ?? m[3] ?? m[4] ?? '').trim();
      if (k.startsWith('on')) continue;

      if (tag === 'img' && k === 'src') {
        const mapped = rewriteMediaUrl(v);
        if (mapped) {
          safeAttrs.push(`src="${escapeAttr(mapped)}"`);
          safeAttrs.push(`data-orig="${escapeAttr(v)}"`);
        }
      } else if (tag === 'img' && (k === 'alt' || k === 'title')) {
        safeAttrs.push(`${k}="${escapeAttr(v)}"`);
      } else if (tag === 'a' && k === 'href') {
        if (/^https?:\/\//i.test(v)) {
          safeAttrs.push(`href="${escapeAttr(v)}"`);
          safeAttrs.push('data-act="open-url"');
          safeAttrs.push(`data-url="${escapeAttr(v)}"`);
        }
      } else if ((tag === 'td' || tag === 'th') && (k === 'colspan' || k === 'rowspan')) {
        const n = Math.min(20, Math.max(1, parseInt(v, 10) || 1));
        safeAttrs.push(`${k}="${n}"`);
      }
    }

    if (tag === 'img') {
      if (!safeAttrs.some((a) => a.startsWith('src='))) return '';
      safeAttrs.push('class="rich-img"');
      safeAttrs.push('loading="lazy"');
      safeAttrs.push('data-act="zoom-img"');
      return `<img ${safeAttrs.join(' ')} />`;
    }
    return safeAttrs.length ? `<${tag} ${safeAttrs.join(' ')}>` : `<${tag}>`;
  });

  return s.trim();
}

function escapeAttr(s) {
  return String(s || '').replace(/[&"<']/g, (c) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', "'": '&#39;' }[c]));
}

function rewriteMediaUrl(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  if (/^data:image\//i.test(s)) return s;
  // 匹配 lnt.xmu.edu.cn(:443) 或 course.xmu.edu.cn 的受保护图片
  const m = s.match(/^https?:\/\/(lnt|course)\.xmu\.edu\.cn(?::\d+)?(\/.*)$/i);
  if (m) return `xmu-media://${m[1].toLowerCase()}${m[2]}`;
  if (s.startsWith('/api/uploads/')) return `xmu-media://lnt${s}`;
  if (/^https?:\/\//i.test(s)) return s;
  return '';
}

/**
 * 作业完整详情：支持实时兜底补抓 /api/activities/{aid}
 */
async function homeworkDetail(todoId) {
  const d = store.getData();
  const t = (d.todos || []).find((x) => String(x.id) === String(todoId));
  if (!t) return null;
  let raw = t.raw || {};
  const aid = t.activityId || raw.id || ((String(t.id || '').match(/^\d+-(\d+)$/) || [])[1] || '');

  // 若该条来自首页简表（缺 raw.data），实时向平台补拉一次完整活动详情并缓存
  if (!raw.data && aid) {
    try {
      const ses = auth.getSession();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      const res = await ses.fetch(`${LNT}/api/activities/${aid}`, {
        headers: { Accept: 'application/json' },
        signal: ctrl.signal,
      }).finally(() => clearTimeout(timer));
      if (res.ok) {
        const full = await res.json();
        if (full && full.id) {
          raw = full;
          t.raw = full;
          store.saveDataSoon();
        }
      }
    } catch {}
  }

  // 若旧版缓存的「我的提交」附件缺少下载 id，按需实时补抓一次 submission_list 并写回缓存
  const curLatest = ((t.submission || {}).latest) || {};
  if (aid && Array.isArray(curLatest.files) && curLatest.files.some((f) => !f.id)) {
    try {
      const subMap = await fetchSubmissions([aid], { concurrency: 1, timeout: 6000 });
      const freshSub = subMap.get(String(aid));
      if (freshSub) {
        t.submission = freshSub;
        t.submitted = freshSub.count > 0;
        store.saveDataSoon();
      }
    } catch {}
  }

  const rdata = raw.data || {};
  const rawDesc = String(rdata.description || '');
  // 学术诚信保护：仅在作业已截止或本人已提交作答后才展示平台返回的参考答案字段
  const canShowRefAns = !!(t.done || (((t.submission || {}).count) > 0));
  const rawRefAns = canShowRefAns ? String(rdata.reference_answer || '') : '';
  const uploads = Array.isArray(raw.uploads) ? raw.uploads : [];
  const latest = ((t.submission || {}).latest) || {};

  return {
    id: t.id,
    activityId: String(aid || ''),
    title: t.title,
    courseId: t.courseId,
    courseName: t.courseName,
    url: t.url || (t.courseId && aid ? `${LNT}/course/${t.courseId}/learning-activity#/${aid}` : ''),
    descriptionHtml: sanitizeRichHtml(rawDesc),
    referenceAnswerHtml: sanitizeRichHtml(rawRefAns),
    scoreRule: rdata.score_rule === 'highest' ? '最高得分' : rdata.score_rule === 'last' ? '最后一次提交' : '',
    homeworkType: rdata.homework_type || '',
    attachments: uploads
      .filter((u) => u && u.id)
      .map((u, idx) => {
        const ext = (path.extname(u.name || '').slice(1) || u.type || '').toLowerCase();
        const key = `teacher:${t.id}:${idx}`;
        const local = publicManifest()[key];
        return {
          id: u.id,
          idx,
          key,
          name: u.name || '附件',
          size: u.size || 0,
          ext,
          allowDownload: u.allow_download !== false,
          canInlinePreview: /^(pdf|png|jpe?g|gif|webp|svg|txt)$/i.test(ext) && u.allow_download !== false,
          localPath: local ? local.path : '',
        };
      }),
    mine: (latest.files || []).map((u, idx) => {
      const ext = (path.extname(u.name || '').slice(1) || u.type || '').toLowerCase();
      const key = `mine:${t.id}:${idx}`;
      const local = publicManifest()[key];
      return {
        id: u.id || 0,
        idx,
        key,
        name: u.name || '附件',
        size: u.size || 0,
        ext,
        allowDownload: u.allowDownload !== false,
        canInlinePreview: /^(pdf|png|jpe?g|gif|webp|svg|txt)$/i.test(ext) && u.allowDownload !== false,
        localPath: local ? local.path : '',
      };
    }),
    submissionComment: sanitizeRichHtml(latest.commentText || ''),
    answerFiles: matchAnswerFilesForTodo(t, d.files || []).map((f) => {
      const key = `file:${f.id}`;
      const local = publicManifest()[key];
      const ext = String(f.type || '').toLowerCase();
      return {
        id: f.id,
        uploadId: f.uploadId,
        key,
        name: f.title,
        size: f.sizeBytes || 0,
        ext,
        chapter: f.moduleName || f.chapter || '',
        allowDownload: f.allowDownload !== false,
        canInlinePreview: /^(pdf|png|jpe?g|gif|webp|svg|txt)$/i.test(ext) && f.allowDownload !== false,
        url: f.url || '',
        localPath: local ? local.path : '',
      };
    }),
  };
}

/**
 * 确保某个附件/课件落盘并返回 file:// URL，供内置 PDF / 图片阅读器直接内联渲染
 */
async function ensureLocalForPreview(ref) {
  const item = resolve(ref);
  if (!item) return { ok: false, message: '找不到该文件' };
  const known = publicManifest()[item.key];
  if (known && known.path && fs.existsSync(known.path)) {
    return { ok: true, path: known.path, fileUrl: pathToFileUrl(known.path), ext: item.ext, name: item.name };
  }
  if (!item.allowDownload) {
    return { ok: false, code: 'forbidden', url: item.url, message: '该文件仅限平台在线预览' };
  }
  const r = await enqueue([ref], { skipForbidden: false });
  const after = publicManifest()[item.key];
  if (r && r.ok && after && after.path) {
    return { ok: true, path: after.path, fileUrl: pathToFileUrl(after.path), ext: item.ext, name: item.name };
  }
  return { ok: false, url: item.url, message: (r && r.message) || '预加载预览文件失败' };
}

function pathToFileUrl(p) {
  const norm = path.resolve(p).replace(/\\/g, '/');
  return encodeURI(`file:///${norm.replace(/^\/+/, '')}`).replace(/#/g, '%23').replace(/\?/g, '%3F');
}

/**
 * 处理 xmu-media:// 请求：带持久磁盘缓存 + persist:xmu 会话鉴权
 */
async function handleMediaProtocol(reqUrl) {
  const u = new URL(reqUrl);
  const host = u.hostname === 'course' ? 'https://course.xmu.edu.cn' : LNT;
  const remoteUrl = `${host}${u.pathname}${u.search}`;
  const hash = crypto.createHash('sha1').update(remoteUrl).digest('hex');
  const dir = mediaCacheDir();
  const binFile = path.join(dir, `${hash}.bin`);
  const metaFile = path.join(dir, `${hash}.json`);

  if (fs.existsSync(binFile) && fs.existsSync(metaFile)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      const buf = fs.readFileSync(binFile);
      return new Response(buf, {
        status: 200,
        headers: { 'Content-Type': meta.ct || 'image/png', 'Cache-Control': 'public, max-age=31536000' },
      });
    } catch {}
  }

  const fetchOnce = async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30000);
    try {
      const r = await rawRequest(remoteUrl, {
        signal: ctrl.signal,
        headers: {
          Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
          Referer: `${LNT}/user/index`,
        },
      });
      const buf = await readAll(r.stream);
      return { status: r.status, ok: r.ok, headers: r.headers, buf };
    } catch {
      return { status: 599, ok: false, headers: {}, buf: Buffer.alloc(0) };
    } finally {
      clearTimeout(timer);
    }
  };

  let res = await fetchOnce();
  const ct0 = String(res.headers['content-type'] || '');
  if (res.status === 401 || res.status === 403 || /text\/html/i.test(ct0)) {
    // 会话过期时自动触发一次静默续期再重试
    const prof = await fetchProfile({ timeout: 4000 });
    if (!prof) {
      const re = await loginKeeper();
      if (re && re.ok) res = await fetchOnce();
    }
  }

  const ct = String(res.headers['content-type'] || 'application/octet-stream');
  if (!res.ok || /text\/html/i.test(ct)) {
    return new Response('Unauthorized media', { status: 401 });
  }

  const buf = res.buf;
  if (buf.length > 0 && buf.length < 25 * 1024 * 1024) {
    try {
      fs.writeFileSync(binFile, buf);
      fs.writeFileSync(metaFile, JSON.stringify({ url: remoteUrl, ct, size: buf.length, at: Date.now() }), 'utf8');
    } catch {}
  }
  return new Response(buf, {
    status: 200,
    headers: { 'Content-Type': ct, 'Cache-Control': 'public, max-age=86400' },
  });
}

/* ---------------- 作业与答案一键整理下载 ---------------- */
function hwArchiveDir(courseName, hwTitle) {
  return path.join(rootDir(), '作业整理', safeName(courseName || '未分类课程'), safeName(hwTitle || '未命名作业'));
}

function courseAnswerArchiveDir(courseName) {
  return path.join(rootDir(), '作业整理', safeName(courseName || '未分类课程'), '课程参考答案汇总');
}

async function fetchMediaBytes(remoteUrl) {
  const hash = crypto.createHash('sha1').update(remoteUrl).digest('hex');
  const dir = mediaCacheDir();
  const binFile = path.join(dir, `${hash}.bin`);
  const metaFile = path.join(dir, `${hash}.json`);
  if (fs.existsSync(binFile) && fs.existsSync(metaFile)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      return { buf: fs.readFileSync(binFile), ct: meta.ct || 'image/png' };
    } catch {}
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const r = await rawRequest(remoteUrl, {
      signal: ctrl.signal,
      headers: {
        Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
        Referer: `${LNT}/user/index`,
      },
    });
    const buf = await readAll(r.stream);
    const ct = String(r.headers['content-type'] || 'image/png');
    if (r.ok && !/text\/html/i.test(ct) && buf.length > 0 && buf.length < 25 * 1024 * 1024) {
      try {
        fs.writeFileSync(binFile, buf);
        fs.writeFileSync(metaFile, JSON.stringify({ url: remoteUrl, ct, size: buf.length, at: Date.now() }), 'utf8');
      } catch {}
      return { buf, ct };
    }
  } catch {}
  finally {
    clearTimeout(timer);
  }
  return null;
}

function extFromContentType(ct) {
  const s = String(ct || '').toLowerCase();
  if (s.includes('jpeg') || s.includes('jpg')) return 'jpg';
  if (s.includes('webp')) return 'webp';
  if (s.includes('gif')) return 'gif';
  if (s.includes('svg')) return 'svg';
  return 'png';
}

async function localizeHtmlImages(html, assetsDir) {
  if (!html || !/<img\b/i.test(html)) return html || '';
  const urls = new Set();
  const re = /<img\b[^>]*\bsrc="([^"]+)"/gi;
  let m;
  while ((m = re.exec(html))) urls.add(m[1]);
  if (!urls.size) return html;

  fs.mkdirSync(assetsDir, { recursive: true });
  const map = new Map();
  let idx = 0;
  for (const src of urls) {
    if (/^data:image\//i.test(src)) continue;
    let remote = src;
    if (src.startsWith('xmu-media://')) {
      const u = new URL(src);
      const host = u.hostname === 'course' ? 'https://course.xmu.edu.cn' : LNT;
      remote = `${host}${u.pathname}${u.search}`;
    }
    if (!/^https?:\/\//i.test(remote)) continue;
    const got = await fetchMediaBytes(remote);
    if (got && got.buf && got.buf.length) {
      idx += 1;
      const fname = `img-${String(idx).padStart(2, '0')}.${extFromContentType(got.ct)}`;
      fs.writeFileSync(path.join(assetsDir, fname), got.buf);
      map.set(src, `./assets/${fname}`);
    }
  }
  let out = html;
  for (const [orig, rel] of map.entries()) {
    out = out.split(`src="${orig}"`).join(`src="${rel}"`);
  }
  return out;
}

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtDateCN(ms) {
  return ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '—';
}

function buildOfflineHomeworkHtml({ todo, detail, descHtml, refAnsHtml, subCommentHtml, savedTeacher, savedAnswers, savedMine }) {
  const sub = todo.submission || {};
  const latest = sub.latest || {};
  const listHtml = (arr, subFolder) =>
    arr.length
      ? `<ul>${arr.map((f) => `<li><a href="./${encodeURIComponent(subFolder)}/${encodeURIComponent(path.basename(f))}">${escHtml(path.basename(f))}</a></li>`).join('')}</ul>`
      : '<p class="muted">无</p>';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escHtml(todo.title || '作业详情')} · ${escHtml(todo.courseName || '')}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; max-width: 920px; margin: 28px auto; padding: 0 20px 48px; color: #1e293b; background: #f8fafc; line-height: 1.7; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 22px 26px; margin-bottom: 18px; box-shadow: 0 1px 2px rgba(15,23,42,.04); }
    h1 { margin: 0 0 8px; font-size: 22px; color: #0f172a; }
    h2 { margin: 0 0 12px; font-size: 16px; color: #0f172a; border-left: 4px solid #2563eb; padding-left: 10px; }
    .meta { display: flex; flex-wrap: wrap; gap: 14px; font-size: 13px; color: #475569; margin-top: 8px; }
    .meta b { color: #0f172a; }
    .paper img { max-width: 100%; height: auto; border-radius: 6px; border: 1px solid #e2e8f0; background: #fff; padding: 4px; margin: 6px 0; }
    .paper table { border-collapse: collapse; margin: 10px 0; }
    .paper td, .paper th { border: 1px solid #cbd5e1; padding: 6px 10px; }
    .score { background: #ecfdf5; border: 1px solid #a7f3d0; color: #065f46; padding: 12px 16px; border-radius: 8px; margin-bottom: 14px; }
    .muted { color: #64748b; font-size: 13px; }
    a { color: #2563eb; text-decoration: none; }
    a:hover { text-decoration: underline; }
    ul { margin: 6px 0; padding-left: 20px; }
    li { margin: 4px 0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escHtml(todo.title || '未命名作业')}</h1>
    <div class="meta">
      <span>课程：<b>${escHtml(todo.courseName || '—')}</b></span>
      ${todo.moduleName ? `<span>章节：<b>${escHtml(todo.moduleName)}</b></span>` : ''}
      <span>截止：<b>${escHtml(fmtDateCN(todo.dueAt))}</b></span>
      <span>提交：<b>${sub.count ? `已交 ${sub.count} 次（${fmtDateCN(latest.submittedAt)}）` : '未提交'}</b></span>
      ${latest.score != null ? `<span>得分：<b>${escHtml(latest.score)} 分</b></span>` : ''}
    </div>
  </div>
  ${latest.score != null || latest.comment ? `<div class="score"><strong>教师批阅：</strong>${latest.score != null ? `得分 ${escHtml(latest.score)} 分` : ''}${latest.comment ? ` · 评语：${escHtml(latest.comment)}` : ''}</div>` : ''}
  <div class="card">
    <h2>一、作业原题与说明</h2>
    <div class="paper">${descHtml || '<p class="muted">老师未填写文字题干，请查看下方题目附件。</p>'}</div>
  </div>
  <div class="card">
    <h2>二、题目附件</h2>
    ${listHtml(savedTeacher, '题目附件')}
  </div>
  <div class="card">
    <h2>三、作业参考答案</h2>
    ${refAnsHtml ? `<div class="paper" style="margin-bottom:12px">${refAnsHtml}</div>` : ''}
    ${listHtml(savedAnswers, '作业答案')}
  </div>
  <div class="card">
    <h2>四、我的提交</h2>
    ${subCommentHtml ? `<div class="paper" style="margin-bottom:10px">${subCommentHtml}</div>` : ''}
    ${listHtml(savedMine, '我的提交')}
  </div>
</body>
</html>`;
}

/**
 * 将单个文件按目标目录下载（若本地 manifest 已有相同大小文件则直接复用复制，避免重复下载）
 */
async function downloadResolvedToDir(ref, customDir) {
  const item = resolve(ref);
  if (!item) return { ok: false, skipped: true };
  if (!item.allowDownload) return { ok: false, forbidden: true, name: item.name };
  item.customDir = customDir;
  const r = await runOne(item);
  if (r && r.ok) return { ok: true, path: r.path, skipped: !!r.skipped };
  return { ok: false, code: r && r.code, message: r && r.message };
}

/**
 * 一键整理下载作业全套资料（原题离线HTML + 题图 + 题目附件 + 匹配到的作业答案 + 我的提交）
 * @param {string[]} todoIds
 * @param {{ includeMine?: boolean, includeAnswers?: boolean, includeCourseAnswers?: boolean }} opts
 */
async function downloadHomeworkBundle(todoIds, opts = {}) {
  const ids = Array.isArray(todoIds) ? todoIds.map(String) : [String(todoIds)];
  const includeMine = opts.includeMine !== false;
  const includeAnswers = opts.includeAnswers !== false;
  const includeCourseAnswers = !!opts.includeCourseAnswers;

  const d = store.getData();
  const todos = ids
    .map((id) => (d.todos || []).find((x) => String(x.id) === id))
    .filter(Boolean);

  if (!todos.length) return { ok: false, message: '没有找到可整理的作业，请先同步一次' };

  const batchId = `hw${++batchSeq}`;
  const job = { batchId, items: [], total: todos.length, done: 0, failed: 0, skippedForbidden: 0, canceled: false };
  batches.set(batchId, job);

  emit({
    state: 'batch',
    batchId,
    total: todos.length,
    skippedForbidden: 0,
    skippedExisting: 0,
    items: todos.map((t) => ({ key: `hw:${t.id}`, name: t.title, courseName: t.courseName, size: 0 })),
    message: `开始整理下载 ${todos.length} 项作业及答案…`,
  });

  let savedFiles = 0;
  let savedAnswersCount = 0;
  let skippedForbidden = 0;
  let lastDir = '';
  const touchedCourseIds = new Set();
  const matchedAnswerIds = new Set();

  for (const t of todos) {
    if (job.canceled) break;
    touchedCourseIds.add(String(t.courseId || ''));
    try {
      const detail = await homeworkDetail(t.id);
      if (!detail) continue;
      const baseDir = hwArchiveDir(t.courseName, t.title);
      fs.mkdirSync(baseDir, { recursive: true });
      lastDir = baseDir;

      const assetsDir = path.join(baseDir, 'assets');
      const descHtml = await localizeHtmlImages(detail.descriptionHtml || '', assetsDir);
      const refAnsHtml = includeAnswers ? await localizeHtmlImages(detail.referenceAnswerHtml || '', assetsDir) : '';
      const subCommentHtml = includeMine ? await localizeHtmlImages(detail.submissionComment || '', assetsDir) : '';

      const savedTeacher = [];
      for (const a of detail.attachments || []) {
        if (job.canceled) break;
        const r = await downloadResolvedToDir({ kind: 'teacher', id: t.id, idx: a.idx }, path.join(baseDir, '题目附件'));
        if (r.ok && r.path) {
          savedTeacher.push(r.path);
          savedFiles += 1;
        } else if (r.forbidden) {
          skippedForbidden += 1;
        }
      }

      const savedAnswers = [];
      if (includeAnswers) {
        for (const af of detail.answerFiles || []) {
          if (job.canceled) break;
          matchedAnswerIds.add(String(af.id));
          const r = await downloadResolvedToDir({ kind: 'file', id: af.id }, path.join(baseDir, '作业答案'));
          if (r.ok && r.path) {
            savedAnswers.push(r.path);
            savedFiles += 1;
            savedAnswersCount += 1;
          } else if (r.forbidden) {
            skippedForbidden += 1;
          }
        }
        if (refAnsHtml) {
          const ansDir = path.join(baseDir, '作业答案');
          fs.mkdirSync(ansDir, { recursive: true });
          fs.writeFileSync(
            path.join(ansDir, '参考答案.html'),
            `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>${escHtml(t.title)} - 参考答案</title><style>body{font-family:-apple-system,"Microsoft YaHei",sans-serif;max-width:860px;margin:24px auto;padding:0 18px;line-height:1.7;}img{max-width:100%;height:auto;}</style></head><body><h2>${escHtml(t.title)} · 参考答案</h2>${refAnsHtml.replace(/\.\/assets\//g, '../assets/')}</body></html>`,
            'utf8'
          );
          savedAnswersCount += 1;
        }
      }

      const savedMine = [];
      if (includeMine) {
        for (const m of detail.mine || []) {
          if (job.canceled) break;
          if (!m.id) continue;
          const r = await downloadResolvedToDir({ kind: 'mine', id: t.id, idx: m.idx }, path.join(baseDir, '我的提交'));
          if (r.ok && r.path) {
            savedMine.push(r.path);
            savedFiles += 1;
          } else if (r.forbidden) {
            skippedForbidden += 1;
          }
        }
      }

      const offlineHtml = buildOfflineHomeworkHtml({
        todo: t,
        detail,
        descHtml,
        refAnsHtml,
        subCommentHtml,
        savedTeacher,
        savedAnswers,
        savedMine,
      });
      fs.writeFileSync(path.join(baseDir, '00-原题与说明.html'), offlineHtml, 'utf8');

      record(`hw:${t.id}`, {
        name: t.title,
        courseName: t.courseName,
        path: baseDir,
        bytes: 0,
        at: Date.now(),
      });
      job.done += 1;
    } catch {
      job.failed += 1;
    }
  }

  // 可选：同步打包同一课程下未能归入单个作业的通用参考答案文件（如 选填第一章（答案）.pdf）
  if (includeCourseAnswers && !job.canceled) {
    const extraAnswers = (d.files || []).filter(
      (f) => touchedCourseIds.has(String(f.courseId || '')) && isAnswerFile(f) && !matchedAnswerIds.has(String(f.id))
    );
    for (const af of extraAnswers) {
      if (job.canceled) break;
      const r = await downloadResolvedToDir({ kind: 'file', id: af.id }, courseAnswerArchiveDir(af.courseName));
      if (r.ok && r.path) {
        savedFiles += 1;
        savedAnswersCount += 1;
      } else if (r.forbidden) {
        skippedForbidden += 1;
      }
    }
  }

  batches.delete(batchId);
  const summary = `已整理 ${job.done} 项作业（共归档 ${savedFiles} 个文件${savedAnswersCount ? `，含 ${savedAnswersCount} 份答案` : ''}${skippedForbidden ? `，跳过 ${skippedForbidden} 个仅预览文件` : ''}）`;
  emit({
    state: 'batchEnd',
    batchId,
    total: todos.length,
    done: job.done,
    failed: job.failed,
    skipped: 0,
    skippedForbidden,
    failedList: [...failedItems.values()].slice(-20),
    message: summary,
  });

  const targetOpenDir = todos.length === 1 && lastDir
    ? lastDir
    : touchedCourseIds.size === 1 && lastDir
      ? path.dirname(lastDir)
      : path.join(rootDir(), '作业整理');

  return {
    ok: true,
    done: job.done,
    failed: job.failed,
    savedFiles,
    savedAnswersCount,
    skippedForbidden,
    dir: targetOpenDir,
    message: summary,
  };
}

/**
 * 仅一键下载指定课程（或全部课程）的作业参考答案并按课程归档到「作业整理\<课程名>\课程参考答案汇总」
 */
async function downloadHomeworkAnswers(courseIds = []) {
  const d = store.getData();
  const filterSet = Array.isArray(courseIds) && courseIds.length ? new Set(courseIds.map(String)) : null;

  const ansFiles = (d.files || []).filter((f) => isAnswerFile(f) && (!filterSet || filterSet.has(String(f.courseId || ''))));
  const refTodos = (d.todos || []).filter((t) => {
    if (filterSet && !filterSet.has(String(t.courseId || ''))) return false;
    const raw = t.raw || {};
    const rd = raw.data || {};
    const canShow = !!(t.done || (((t.submission || {}).count) > 0));
    return canShow && !!String(rd.reference_answer || '').trim();
  });

  const total = ansFiles.length + refTodos.length;
  if (!total) {
    return { ok: false, message: '当前筛选范围内暂未发现已发布的作业参考答案文件' };
  }

  const batchId = `ans${++batchSeq}`;
  const job = { batchId, items: [], total, done: 0, failed: 0, skippedForbidden: 0, canceled: false };
  batches.set(batchId, job);
  emit({
    state: 'batch',
    batchId,
    total,
    skippedForbidden: 0,
    skippedExisting: 0,
    items: ansFiles.map((f) => ({ key: `file:${f.id}`, name: f.title, courseName: f.courseName, size: f.sizeBytes || 0 })),
    message: `开始整理下载 ${total} 份作业参考答案…`,
  });

  let skippedForbidden = 0;
  let lastCourseDir = '';
  for (const af of ansFiles) {
    if (job.canceled) break;
    const destDir = courseAnswerArchiveDir(af.courseName);
    lastCourseDir = destDir;
    const r = await downloadResolvedToDir({ kind: 'file', id: af.id }, destDir);
    if (r.ok) job.done += 1;
    else if (r.forbidden) skippedForbidden += 1;
    else job.failed += 1;
  }

  for (const t of refTodos) {
    if (job.canceled) break;
    try {
      const detail = await homeworkDetail(t.id);
      if (detail && detail.referenceAnswerHtml) {
        const destDir = courseAnswerArchiveDir(t.courseName);
        fs.mkdirSync(destDir, { recursive: true });
        lastCourseDir = destDir;
        const localized = await localizeHtmlImages(detail.referenceAnswerHtml, path.join(destDir, 'assets'));
        fs.writeFileSync(
          path.join(destDir, `${safeName(t.title)}-参考答案.html`),
          `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>${escHtml(t.title)} - 参考答案</title><style>body{font-family:-apple-system,"Microsoft YaHei",sans-serif;max-width:860px;margin:24px auto;padding:0 18px;line-height:1.7;}img{max-width:100%;height:auto;}</style></head><body><h2>${escHtml(t.courseName || '')} · ${escHtml(t.title)} · 参考答案</h2>${localized}</body></html>`,
          'utf8'
        );
        job.done += 1;
      }
    } catch {
      job.failed += 1;
    }
  }

  batches.delete(batchId);
  const summary = `已整理下载 ${job.done} 份作业答案${skippedForbidden ? `（跳过 ${skippedForbidden} 份仅在线预览答案）` : ''}`;
  emit({
    state: 'batchEnd',
    batchId,
    total,
    done: job.done,
    failed: job.failed,
    skipped: 0,
    skippedForbidden,
    failedList: [...failedItems.values()].slice(-20),
    message: summary,
  });

  return {
    ok: job.done > 0,
    done: job.done,
    failed: job.failed,
    skippedForbidden,
    dir: filterSet && filterSet.size === 1 && lastCourseDir ? lastCourseDir : path.join(rootDir(), '作业整理'),
    message: summary,
  };
}

function openPathDirect(targetPath) {
  const dir = targetPath && fs.existsSync(targetPath) ? targetPath : path.join(rootDir(), '作业整理');
  fs.mkdirSync(dir, { recursive: true });
  shell.openPath(dir);
  return { ok: true, dir };
}

function openFile(key) {
  const m = readManifest()[key];
  if (!m || !fs.existsSync(m.path)) return { ok: false, message: '本地文件已不在，请重新下载' };
  shell.openPath(m.path);
  return { ok: true, path: m.path };
}

function reveal(key) {
  const m = readManifest()[key];
  if (m && m.path && fs.existsSync(m.path)) {
    shell.showItemInFolder(m.path);
    return { ok: true, path: m.path };
  }
  return openDir();
}

function openDir() {
  fs.mkdirSync(rootDir(), { recursive: true });
  shell.openPath(rootDir());
  return { ok: true, dir: rootDir() };
}

module.exports = {
  setLoginKeeper,
  setListener,
  enqueue,
  retryFailed,
  clearFailed,
  getQueueState,
  cancel,
  homeworkDetail,
  downloadHomeworkBundle,
  downloadHomeworkAnswers,
  matchAnswerFilesForTodo,
  isAnswerFile,
  openPathDirect,
  ensureLocalForPreview,
  handleMediaProtocol,
  sanitizeRichHtml,
  openFile,
  reveal,
  openDir,
  manifest: publicManifest,
  rootDir,
  resolve,
};
