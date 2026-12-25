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
const { app, shell } = require('electron');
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
  const bucket = kind === 'mine' ? '我的提交' : kind === 'teacher' ? '作业附件' : '课件';
  const course = safeName(courseName || '未分类课程');
  return path.join(rootDir(), bucket, course);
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

  const dir = subDirOf(item.kind, item.courseName);
  const known = readManifest()[item.key];
  if (known && known.path && fs.existsSync(known.path) && (!item.size || Number(known.bytes) === Number(item.size))) {
    onBytes({ received: Number(known.bytes) || 0, total: Number(known.bytes) || 0, speed: 0, path: known.path, skipped: true });
    return { path: known.path, bytes: Number(known.bytes) || 0, skipped: true };
  }
  const dest = targetPath(dir, safeName(item.name, `${item.uploadId}`), item.size);
  if (dest.exists) {
    onBytes({ received: Number(item.size) || 0, total: Number(item.size) || 0, speed: 0, path: dest.path, skipped: true });
    return { path: dest.path, bytes: Number(item.size) || 0, skipped: true };
  }

  const res = await headGuard(ses.fetch(url, { redirect: 'follow', headers, signal }), HEAD_MS, ctrl);

  if (res.status === 401 || (res.status >= 300 && res.status < 400)) {
    const e = new Error('登录态已失效');
    e.code = 'login';
    throw e;
  }
  if (!res.ok) {
    let msg = '';
    arm(HEAD_MS);
    try {
      msg = String(JSON.parse(await res.text()).message || '');
    } catch {}
    disarm();
    const e = new Error(res.status === 403 ? '老师未开放该文件下载（可点在线预览）' : msg || `下载失败（HTTP ${res.status}）`);
    e.code = res.status === 403 ? 'forbidden' : 'http';
    e.status = res.status;
    throw e;
  }

  const ct = String(res.headers.get('content-type') || '');
  if (/text\/html/i.test(ct) && item.ext !== 'html') {
    const e = new Error('登录会话已过期，返回了登录页');
    e.code = 'login';
    throw e;
  }

  const total = Number(res.headers.get('content-length')) || Number(item.size) || 0;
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
    await pipeline(toReadable(res.body), counter, fs.createWriteStream(tmp));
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
    const ses = auth.getSession();
    return ses.fetch(remoteUrl, {
      redirect: 'follow',
      headers: {
        Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
        Referer: `${LNT}/user/index`,
      },
    });
  };

  let res = await fetchOnce();
  const ct0 = String(res.headers.get('content-type') || '');
  if (res.status === 401 || res.status === 403 || /text\/html/i.test(ct0)) {
    // 会话过期时自动触发一次静默续期再重试
    const prof = await fetchProfile({ timeout: 4000 });
    if (!prof) {
      const re = await loginKeeper();
      if (re && re.ok) res = await fetchOnce();
    }
  }

  const ct = String(res.headers.get('content-type') || 'application/octet-stream');
  if (!res.ok || /text\/html/i.test(ct)) {
    return new Response('Unauthorized media', { status: 401 });
  }

  const buf = Buffer.from(await res.arrayBuffer());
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
