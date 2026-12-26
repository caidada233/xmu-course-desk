'use strict';

/* ==========================================================================
   厦大课程助手 3.0 — 双主题 · 原题富文本/公式/PDF内联看题 · 多选批量下载
   ========================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const S = {
  page: 'home',
  q: '',
  hwFilter: 'all',
  hwCourse: '',
  hwGroup: 'course', // course | chapter
  matCourse: '',
  matStatus: 'all', // all | todo | done | preview
  matType: 'all', // all | pdf | ppt | doc | other
  selectedFiles: new Set(), // 多选的 file.id 集合
  lastClickedFileId: '', // 支持 Shift 连选
  courseId: null,
  state: null,
  busy: false,
  sig: '',
  progressText: '',
  paperLightImg: true,
  dl: {}, // key -> {state, name, courseName, received, total, speed, code, message}
  dlDone: {}, // key -> {name, path, bytes}
  dlFailed: {}, // key -> {key, name, courseName, code, message, url}
  dlRecent: [], // 最近队列记录 [{key, name, courseName}]
  batch: null, // {batchId, total, done, failed, skippedForbidden}
  dockOpen: false,
  dockExpanded: false,
  lbZoom: 1,
};

/* ---------------- 基础工具 ---------------- */
function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmt(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtShort(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${p(d.getHours())}:${p(d.getMinutes())}`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

function remain(ms) {
  if (!ms) return '';
  const diff = ms - Date.now();
  if (diff < 0) {
    const h = Math.floor(-diff / 3600000);
    return h < 24 ? `逾期 ${h} 小时` : `逾期 ${Math.floor(h / 24)} 天`;
  }
  const h = Math.floor(diff / 3600000);
  if (h < 1) return `剩 ${Math.max(1, Math.floor(diff / 60000))} 分钟`;
  if (h < 24) return `剩 ${h} 小时`;
  return `剩 ${Math.floor(h / 24)} 天`;
}

function match(q, ...fields) {
  if (!q) return true;
  const s = q.toLowerCase();
  return fields.some((f) => String(f || '').toLowerCase().includes(s));
}

function sizeText(n) {
  if (typeof n === 'string' && /[a-zA-Z]/.test(n)) return n;
  const v = Number(n) || 0;
  if (!v) return '';
  if (v < 1024) return `${v} B`;
  if (v < 1048576) return `${Math.round(v / 1024)} KB`;
  return `${(v / 1048576).toFixed(1)} MB`;
}

function extCategory(ext, isPage = false) {
  if (isPage || ext === 'page') return { cls: 'page', label: '页面' };
  const e = String(ext || '').toLowerCase();
  if (e === 'pdf') return { cls: 'pdf', label: 'PDF' };
  if (/^ppt/.test(e)) return { cls: 'ppt', label: 'PPT' };
  if (/^(doc|rtf|txt|md)/.test(e)) return { cls: 'doc', label: e === 'txt' ? 'TXT' : 'DOC' };
  if (/^(xls|csv)/.test(e)) return { cls: 'xls', label: 'XLS' };
  if (/^(png|jpe?g|gif|webp|bmp|svg|image)/.test(e)) return { cls: 'img', label: 'IMG' };
  return { cls: 'zip', label: (e || 'FILE').slice(0, 4).toUpperCase() };
}

/* ---------------- 主题系统（浅色 / 深色 / 跟随系统） ---------------- */
const SUN_SVG = '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="3.2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
const MOON_SVG = '<svg viewBox="0 0 16 16"><path d="M13.2 10.2A5.5 5.5 0 0 1 5.8 2.8a5.6 5.6 0 1 0 7.4 7.4Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';

function currentThemeSetting() {
  return (Settings().theme) || localStorage.getItem('xmu_theme') || 'light';
}

function effectiveIsDark(pref = currentThemeSetting()) {
  if (pref === 'dark') return true;
  if (pref === 'light') return false;
  return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}

function applyTheme(pref = currentThemeSetting(), syncMain = true) {
  const isDark = effectiveIsDark(pref);
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
  localStorage.setItem('xmu_theme', pref);
  const iconEl = $('#themeIcon');
  const labelEl = $('#themeLabel');
  if (iconEl) iconEl.innerHTML = isDark ? MOON_SVG : SUN_SVG;
  if (labelEl) {
    labelEl.textContent = pref === 'system' ? `跟随系统 (${isDark ? '深色' : '浅色'})` : isDark ? '深色模式' : '浅色模式';
  }
  if (syncMain && window.xmu && window.xmu.syncThemeOverlay) {
    window.xmu.syncThemeOverlay(isDark).catch(() => {});
  }
}

async function toggleThemeQuick() {
  const next = effectiveIsDark() ? 'light' : 'dark';
  if (S.state && S.state.settings) S.state.settings.theme = next;
  applyTheme(next, true);
  if (window.xmu && window.xmu.saveSettings) {
    await window.xmu.saveSettings({ theme: next });
  }
  if (S.page === 'settings') render();
}

if (window.matchMedia) {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (currentThemeSetting() === 'system') applyTheme('system', true);
  });
}

/* ---------------- 数据访问 ---------------- */
const D = () => (S.state && S.state.data) || {};
const Settings = () => (S.state && S.state.settings) || {};
const Runtime = () => (S.state && S.state.runtime) || {};

const courses = () =>
  (D().courses || []).slice().sort((a, b) => {
    const pa = (D().todos || []).filter((t) => String(t.courseId) === String(a.id) && !((t.submission || {}).count) && !t.done).length;
    const pb = (D().todos || []).filter((t) => String(t.courseId) === String(b.id) && !((t.submission || {}).count) && !t.done).length;
    if (pa !== pb) return pb - pa;
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh');
  });

function hueOf(id) {
  let h = 0;
  for (const ch of String(id || '')) h = (h * 37 + ch.charCodeAt(0)) % 360;
  return h;
}

const allTodos = () => D().todos || [];
const files = () => D().files || [];
const notices = () => D().notices || [];

const isHW = (t) => /作业|测试|考试|测验|练习/.test(t.type || '');
const assignments = () => allTodos().filter(isHW);

function hwState(t) {
  const n = ((t.submission || {}).count) || 0;
  if (n > 0) return 'submitted';
  return t.done ? 'missing' : 'pending';
}

const HW_META = {
  submitted: { label: '已提交', tag: 'green' },
  pending: { label: '待提交', tag: 'blue' },
  missing: { label: '逾期未交', tag: 'red' },
};

function courseName(id) {
  const c = courses().find((x) => String(x.id) === String(id));
  return c ? c.name : '';
}

function isFileDownloadable(f) {
  if (!f || f.type === 'page') return false;
  return f.allowDownload !== false;
}

function isAnswerFileUI(f) {
  if (!f || f.type === 'page' || !f.uploadId) return false;
  const txt = `${f.title || ''} ${f.chapter || ''}`;
  if (/(答案|解答|解析|标答|参考答|参考解|\banswers?\b|\bsolutions?\b)/i.test(txt)) return true;
  if (/参考/.test(txt) && !/(参考书|参考文献|参考教材|参考资料|参考阅读)/.test(txt)) return true;
  return false;
}

function answerFilesOfCourse(courseId) {
  return files().filter((f) => (!courseId || String(f.courseId) === String(courseId)) && isAnswerFileUI(f));
}

function archivedHwRec(todoId) {
  return DLrec()[`hw:${todoId}`] || null;
}

/* ---------------- 下载状态与任务管理坞 ---------------- */
const DLOPT = new Map();
const keyOfFile = (id) => `file:${id}`;
const keyOfAttach = (kind, todoId, idx) => `${kind}:${todoId}:${idx}`;
const DLrec = () => ({ ...((S.state && S.state.downloads) || {}), ...(S.dlDone || {}) });
const isDownloadedFile = (f) => !!DLrec()[keyOfFile(f.id)];

function dlView(key) {
  const live = S.dl[key];
  if (live) {
    if (live.state === 'start' || live.state === 'progress') {
      return { kind: 'running', name: live.name, received: live.received || 0, total: live.total || 0, speed: live.speed || 0 };
    }
    if (live.state === 'error') return { kind: 'error', message: live.message, code: live.code, name: live.name };
  }
  const rec = DLrec()[key];
  if (rec) return { kind: 'done', path: rec.path, bytes: rec.bytes, name: rec.name };
  return { kind: 'idle' };
}

function pct(a, b) {
  if (!b) return 15;
  return Math.max(3, Math.min(99, Math.round((a / b) * 100)));
}

function dlCellHtml(key) {
  const opt = DLOPT.get(key) || {};
  const v = dlView(key);
  if (v.kind === 'running') {
    const spd = v.speed ? ` · ${sizeText(v.speed)}/s` : '';
    return `<span class="dl-track"><i style="width:${pct(v.received, v.total)}%"></i></span>
      <span class="dl-num">${esc(sizeText(v.received))}${v.total ? ` / ${esc(sizeText(v.total))}` : ''}${esc(spd)}</span>
      <button class="btn xs ghost" data-act="dl-cancel" data-key="${esc(key)}">取消</button>`;
  }
  if (v.kind === 'done') {
    return `<span class="tag green">✓ 已下载</span>
      <button class="btn xs ghost" data-act="dl-open" data-key="${esc(key)}" title="打开本地文件">打开</button>
      <button class="btn xs ghost" data-act="dl-reveal" data-key="${esc(key)}" title="在资源管理器定位">定位</button>`;
  }
  if (opt.page) {
    return `<button class="btn xs ghost" data-act="preview-online" data-url="${esc(opt.url || '')}" data-title="${esc(opt.title || '课程页面')}">打开页面 ↗</button>`;
  }
  if (opt.forbidden || (v.kind === 'error' && v.code === 'forbidden')) {
    return `<button class="btn xs soft" data-act="preview-online" data-url="${esc(opt.url || '')}" data-title="${esc(opt.title || '在线预览课件')}" title="老师关闭了源文件下载，点击在内置窗口直接在线预览">👁 在线预览</button>`;
  }
  if (v.kind === 'error') {
    return `<span class="tag red" title="${esc(v.message || '')}">失败</span>
      <button class="btn xs ghost" data-act="${esc(opt.retryAct || 'dl-file')}" data-id="${esc(opt.id || '')}" data-hw="${esc(opt.hw || '')}" data-idx="${esc(opt.idx ?? '')}" data-kind="${esc(opt.kind || '')}">重试</button>`;
  }
  return `<button class="btn xs soft" data-act="${esc(opt.dlAct || 'dl-file')}" data-id="${esc(opt.id || '')}" data-hw="${esc(opt.hw || '')}" data-idx="${esc(opt.idx ?? '')}" data-kind="${esc(opt.kind || '')}">↓ ${esc(opt.label || '下载')}</button>`;
}

function refreshDlCell(key) {
  document.querySelectorAll(`[data-dlcell="${key}"]`).forEach((el) => {
    el.innerHTML = dlCellHtml(key);
  });
}

function refreshAllDlCells() {
  document.querySelectorAll('[data-dlcell]').forEach((el) => {
    el.innerHTML = dlCellHtml(el.dataset.dlcell);
  });
}

async function startDownload(refs, opts = {}) {
  const r = await window.xmu.download(refs, opts);
  if (r && !r.ok) {
    toast(r.message || '下载未能启动', r.code === 'all-forbidden' ? '' : 'err');
  } else if (r && r.ok && r.total === 0 && r.message) {
    toast(r.message, 'ok');
  }
  return r;
}

function totalLiveSpeed() {
  let sum = 0;
  for (const v of Object.values(S.dl)) {
    if (v && (v.state === 'progress' || v.state === 'start') && v.speed) sum += v.speed;
  }
  return sum;
}

function updateDlDock() {
  const dock = $('#dlDock');
  const stripBadge = $('#stripDlBadge');
  const runningCount = Object.values(S.dl).filter((v) => v && (v.state === 'start' || v.state === 'progress')).length;
  const failedList = Object.values(S.dlFailed);

  if (stripBadge) {
    if (S.batch) stripBadge.textContent = `下载中 ${S.batch.done}/${S.batch.total}`;
    else if (runningCount) stripBadge.textContent = `下载中 (${runningCount})`;
    else if (failedList.length) stripBadge.textContent = `下载 (${failedList.length} 失败)`;
    else stripBadge.textContent = '下载';
  }

  if (!dock) return;
  if (!S.dockOpen && !S.batch && !runningCount) {
    dock.hidden = true;
    return;
  }
  dock.hidden = false;

  const spd = totalLiveSpeed();
  const spdTxt = spd > 0 ? ` · ${sizeText(spd)}/s` : '';
  const headText = S.batch
    ? `正在批量下载 ${S.batch.done} / ${S.batch.total}${spdTxt}`
    : runningCount
      ? `正在下载 ${runningCount} 个文件${spdTxt}`
      : failedList.length
        ? `下载队列 · ${failedList.length} 项失败`
        : `下载队列 · 已保存 ${Object.keys(DLrec()).length} 个文件`;

  const progPct = S.batch && S.batch.total ? Math.round(((S.batch.done + S.batch.failed) / S.batch.total) * 100) : runningCount ? 45 : 100;

  const rows = [];
  for (const [k, live] of Object.entries(S.dl)) {
    if (!live) continue;
    if (live.state === 'start' || live.state === 'progress') {
      rows.push(`<div class="dl-dock-item">
        <span class="name" title="${esc(live.name)}">${esc(live.name)}</span>
        <span class="dl-num">${esc(sizeText(live.received || 0))}</span>
        <button class="btn xs ghost" data-act="dl-cancel" data-key="${esc(k)}">取消</button>
      </div>`);
    }
  }
  for (const f of failedList.slice(-12)) {
    const isForb = f.code === 'forbidden';
    rows.push(`<div class="dl-dock-item">
      <span class="name" title="${esc(f.message)}">${esc(f.name)}</span>
      <span class="tag ${isForb ? 'orange' : 'red'}">${isForb ? '仅预览' : '失败'}</span>
    </div>`);
  }
  if (!rows.length) {
    for (const item of S.dlRecent.slice(-8).reverse()) {
      rows.push(`<div class="dl-dock-item">
        <span class="name">${esc(item.name)}</span>
        <span class="tag green">✓ 完成</span>
      </div>`);
    }
  }

  dock.innerHTML = `
    <div class="dl-dock-head">
      <span>${esc(headText)}</span>
      <div style="display:flex;gap:4px">
        <button class="btn xs ghost" data-act="dl-dock-toggle">${S.dockExpanded ? '收起' : '展开'}</button>
        ${!S.batch && !runningCount ? '<button class="btn xs ghost" data-act="dl-dock-close">×</button>' : ''}
      </div>
    </div>
    ${S.batch || runningCount ? `<div class="dl-dock-prog"><i style="width:${progPct}%"></i></div>` : ''}
    ${S.dockExpanded ? `<div class="dl-dock-body">${rows.length ? rows.join('') : '<div class="muted" style="text-align:center;padding:12px">暂无近期下载任务</div>'}</div>` : ''}
    <div class="dl-dock-foot">
      ${failedList.some((x) => x.code !== 'forbidden') ? '<button class="btn xs soft" data-act="dl-retry-failed">重试失败项</button>' : ''}
      ${failedList.length ? '<button class="btn xs ghost" data-act="dl-clear-failed">清空失败</button>' : ''}
      <button class="btn xs ghost" data-act="open-dl-dir">打开目录</button>
      ${S.batch ? '<button class="btn xs danger" data-act="dl-cancel-batch">停止全部</button>' : ''}
    </div>
  `;
}

function onDlEvent(p) {
  if (!p) return;
  if (p.state === 'batch') {
    S.batch = p.total > 1 ? { batchId: p.batchId, total: p.total, done: 0, failed: 0, skippedForbidden: p.skippedForbidden || 0 } : null;
    if (p.total > 1) S.dockOpen = true;
    updateDlDock();
    return;
  }
  if (p.state === 'batchEnd') {
    if (S.batch) toast(p.message || '批量下载完成', p.failed ? 'err' : 'ok');
    S.batch = null;
    refreshAllDlCells();
    updateDlDock();
    return;
  }
  if (!p.key) return;
  if (p.code === 'canceled') {
    delete S.dl[p.key];
    refreshDlCell(p.key);
    updateDlDock();
    return;
  }
  if (p.state === 'start') {
    S.dl[p.key] = { state: 'start', name: p.name, courseName: p.courseName, total: p.total, speed: 0 };
  } else if (p.state === 'progress') {
    S.dl[p.key] = { ...(S.dl[p.key] || {}), state: 'progress', name: p.name, received: p.received, total: p.total, speed: p.speed || 0 };
  } else if (p.state === 'done' || p.state === 'exists') {
    delete S.dl[p.key];
    delete S.dlFailed[p.key];
    S.dlDone[p.key] = { name: p.name, path: p.path, bytes: p.bytes };
    S.dlRecent.push({ key: p.key, name: p.name, path: p.path });
    if (S.dlRecent.length > 30) S.dlRecent.shift();
    if (S.batch) S.batch.done += 1;
    else if (p.state === 'done') toast(`已下载：${p.name}`, 'ok');
  } else if (p.state === 'error') {
    S.dl[p.key] = { state: 'error', name: p.name, code: p.code, message: p.message };
    S.dlFailed[p.key] = { key: p.key, name: p.name, courseName: p.courseName, code: p.code, message: p.message, url: p.url };
    if (S.batch) S.batch.failed += 1;
    else toast(p.message || '下载失败', 'err');
  }
  refreshDlCell(p.key);
  updateDlDock();
}

/* ---------------- 课件行与附件行组件 ---------------- */
function fileRow(f, { showCourse = false, selectable = true } = {}) {
  const isPage = f.type === 'page';
  const downloadable = isFileDownloadable(f);
  const key = keyOfFile(f.id);
  const badge = extCategory(f.type, isPage);
  const checked = S.selectedFiles.has(String(f.id));

  DLOPT.set(key, {
    id: f.id,
    page: isPage,
    forbidden: !isPage && !downloadable,
    url: f.url,
    title: `${f.courseName ? f.courseName + ' · ' : ''}${f.title}`,
    dlAct: 'dl-file',
    retryAct: 'dl-file',
    label: '下载',
  });

  const bits = [
    showCourse ? f.courseName : '',
    f.moduleName || f.chapter,
    sizeText(f.size) || '',
    f.updatedAt ? fmtShort(f.updatedAt) : '',
  ].filter(Boolean);

  const checkboxHtml = selectable
    ? downloadable
      ? `<div class="chk-wrap" data-act="toggle-select" data-id="${esc(f.id)}" title="勾选加入批量下载">
           <input type="checkbox" class="chk" ${checked ? 'checked' : ''} tabindex="-1" readonly />
         </div>`
      : `<span class="chk-wrap" title="该文件仅支持在线预览"></span>`
    : '';

  const canQuickPreview = downloadable && /^(pdf|png|jpe?g|gif|webp|svg)$/i.test(f.type || '');

  return `<div class="row ${checked ? 'selected' : ''}" data-act="row-file" data-id="${esc(f.id)}">
    ${checkboxHtml}
    <div class="file-badge ${badge.cls}">${esc(badge.label)}</div>
    <div class="row-main">
      <div class="row-title">${esc(f.title)}</div>
      <div class="row-meta">${bits.map((b) => `<span>${esc(b)}</span>`).join('')}</div>
    </div>
    <div class="row-right">
      ${canQuickPreview ? `<button class="btn xs ghost" data-act="preview-local-file" data-id="${esc(f.id)}" title="在应用内直接预览">预览</button>` : ''}
      <span class="dl-cell" data-dlcell="${esc(key)}">${dlCellHtml(key)}</span>
      <button class="icon-btn" data-act="open-file" data-id="${esc(f.id)}" title="查看文件属性与路径">
        <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 7.4v3.2M8 5.2v.1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
      </button>
    </div>
  </div>`;
}

function attachRow(a, todoId, idx, kind, courseUrl = '') {
  const badge = extCategory(a && a.ext);
  if (!a || !a.id) {
    return `<div class="file-row">
      <div class="file-badge ${badge.cls}">${esc(badge.label)}</div>
      <span class="file-name">${esc((a && a.name) || '附件')}</span>
      <span class="file-size">${esc(sizeText(a && a.size))}</span>
      <span class="tag gray">无下载凭证</span>
    </div>`;
  }
  const key = keyOfAttach(kind, todoId, idx);
  DLOPT.set(key, {
    hw: todoId,
    idx,
    kind,
    forbidden: a.allowDownload === false,
    url: courseUrl,
    title: a.name || '附件预览',
    dlAct: 'dl-attach',
    retryAct: 'dl-attach',
    label: '下载',
  });
  return `<div class="file-row">
    <div class="file-badge ${badge.cls}">${esc(badge.label)}</div>
    <span class="file-name" title="${esc(a.name)}">${esc(a.name || '附件')}</span>
    <span class="file-size">${esc(sizeText(a.size))}</span>
    ${a.canInlinePreview ? `<button class="btn xs soft" data-act="inline-preview-attach" data-hw="${esc(todoId)}" data-idx="${idx}" data-kind="${esc(kind)}">内联看题/预览</button>` : ''}
    <span class="dl-cell" data-dlcell="${esc(key)}">${dlCellHtml(key)}</span>
  </div>`;
}

/* ---------------- 抽屉 / 弹窗 / 灯箱 ---------------- */
let sheetOpen = false;

function openSheet({ title, subHtml = '', sub = '', body = '', footer = '', drawer = false }) {
  const overlay = $('#overlay');
  const modal = $('#modal');
  overlay.classList.toggle('is-drawer', !!drawer);
  modal.classList.toggle('drawer', !!drawer);
  modal.innerHTML = `
    <div class="sheet-head">
      <div style="flex:1;min-width:0">
        <h2>${esc(title)}</h2>
        ${subHtml ? `<div class="sub">${subHtml}</div>` : sub ? `<div class="sub">${esc(sub)}</div>` : ''}
      </div>
      <button class="sheet-close" data-act="close-sheet" title="关闭 (Esc)">
        <svg viewBox="0 0 12 12"><path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
      </button>
    </div>
    <div class="sheet-body" id="sheetBody">${body}</div>
    ${footer ? `<div class="sheet-foot">${footer}</div>` : ''}
  `;
  overlay.hidden = false;
  sheetOpen = true;
}

function closeSheet() {
  $('#overlay').hidden = true;
  $('#overlay').classList.remove('is-drawer');
  $('#modal').classList.remove('drawer');
  sheetOpen = false;
  $('#modal').innerHTML = '';
}

function openLightbox(src, title = '') {
  if (!src) return;
  const lb = $('#lightbox');
  const img = $('#lightboxImg');
  S.lbZoom = 1;
  img.src = src;
  img.style.transform = 'scale(1)';
  $('#lightboxTitle').textContent = title || '题图高清预览（滚轮缩放 · 点击背景关闭）';
  lb.hidden = false;
}

function setLightboxZoom(z) {
  S.lbZoom = Math.min(4, Math.max(0.4, Number(z.toFixed(2))));
  const img = $('#lightboxImg');
  if (img) img.style.transform = `scale(${S.lbZoom})`;
}

function closeLightbox() {
  const lb = $('#lightbox');
  if (lb) lb.hidden = true;
  const img = $('#lightboxImg');
  if (img) img.removeAttribute('src');
}

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toastWrap').appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity .22s';
    setTimeout(() => el.remove(), 240);
  }, 3200);
}

/* ---------------- 页面导航与主渲染 ---------------- */
const PAGE = {
  home: ['总览主页', '待办作业、近期截止与课程动态一目了然'],
  courses: ['我的课程', '当前学期在修课程，点击进入章节目录'],
  assignments: ['作业与题库', '支持原题图片、LaTeX 公式、PDF 题单内联预览与批量下载'],
  materials: ['课件资料', '支持自由勾选批量下载、一键同步新增课件与在线预览'],
  inbox: ['平台通知', '作业发布、课件上传与成绩批阅实时通知'],
  settings: ['偏好设置', '双主题外观、账号认证、极速同步与 MCP 服务'],
};

function setPage(page, opts = {}) {
  S.page = page;
  if (opts.courseId !== undefined) S.courseId = opts.courseId;
  if (page !== 'assignments' && !opts.keepFilter) S.hwCourse = '';
  if (page !== 'materials' && page !== 'courses') S.selectedFiles.clear();
  S.q = '';
  const input = $('#searchInput');
  if (input) input.value = '';
  const clr = $('#btnSearchClear');
  if (clr) clr.hidden = true;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.page === page));
  render({ resetScroll: true });
}

function render({ resetScroll = false } = {}) {
  const content = $('#content');
  if (!content) return;
  const prev = content.scrollTop;

  const meta = PAGE[S.page] || ['', ''];
  let title = meta[0];
  let sub = meta[1];
  let bread = '厦门大学数字化教学平台 · 本地工作台';

  if (S.page === 'courses' && S.courseId) {
    const c = courses().find((x) => String(x.id) === String(S.courseId));
    if (c) {
      title = c.name;
      sub = [c.teacher, c.term, c.klass].filter(Boolean).join(' · ') || '课程章节与课件';
      bread = `我的课程 / ${c.name}`;
    }
  } else {
    bread = `工作台 / ${title}`;
  }

  $('#pageTitle').textContent = title;
  $('#pageSub').textContent = S.busy && S.progressText ? S.progressText : sub;
  const tb = $('#topBreadcrumb');
  if (tb) tb.textContent = bread;

  switch (S.page) {
    case 'home':
      content.innerHTML = renderHome();
      break;
    case 'courses':
      content.innerHTML = S.courseId ? renderCourseDetail(S.courseId) : renderCourses();
      break;
    case 'assignments':
      content.innerHTML = renderAssignments();
      break;
    case 'materials':
      content.innerHTML = renderMaterials();
      break;
    case 'inbox':
      content.innerHTML = renderInbox();
      break;
    case 'settings':
      content.innerHTML = renderSettings();
      break;
    default:
      content.innerHTML = renderHome();
  }

  content.scrollTop = resetScroll ? 0 : prev;
  updateChrome();
}

function emptyState(title, desc, actionHtml = '') {
  return `<div class="empty">
    <h3>${esc(title)}</h3>
    <p>${esc(desc)}</p>
    ${actionHtml}
  </div>`;
}

function loginCta() {
  return emptyState(
    '尚未登录教学平台',
    '前往偏好设置填写统一身份认证学号与密码，一键同步全部课程、作业原题与课件。',
    '<button class="btn primary" data-act="goto-settings">前往登录设置</button>'
  );
}

/* ----- 1. 主页 ----- */
function renderHome() {
  if (!allTodos().length && !courses().length) {
    return S.busy
      ? emptyState('正在同步教学平台…', '首次读取个人中心约需 10-15 秒，之后增量同步仅需约 2 秒。')
      : loginCta();
  }

  const hw = assignments();
  const pending = hw.filter((t) => hwState(t) === 'pending');
  const missing = hw.filter((t) => hwState(t) === 'missing');
  const allFiles = files();
  const undownloaded = allFiles.filter((f) => isFileDownloadable(f) && !isDownloadedFile(f));
  const soon = pending.filter((t) => t.dueAt && t.dueAt - Date.now() < 3 * 86400000);

  const stats = `<div class="stats">
    <div class="stat hi" data-act="goto-assignments" data-filter="pending">
      <div class="stat-top"><span>待提交作业</span><em class="stat-pill">${soon.length ? `${soon.length} 项近3天截止` : '进行中'}</em></div>
      <b>${pending.length}</b>
    </div>
    <div class="stat ${missing.length ? 'bad' : ''}" data-act="goto-assignments" data-filter="missing">
      <div class="stat-top"><span>逾期未交</span><em class="stat-pill">${missing.length ? '需留意' : '无逾期'}</em></div>
      <b>${missing.length}</b>
    </div>
    <div class="stat" data-act="goto-materials" data-status="todo">
      <div class="stat-top"><span>可下载新课件</span><em class="stat-pill">共 ${allFiles.length} 份资料</em></div>
      <b>${undownloaded.length}</b>
    </div>
    <div class="stat" data-act="goto-courses">
      <div class="stat-top"><span>本学期课程</span><em class="stat-pill">点击查看章节</em></div>
      <b>${courses().length}</b>
    </div>
  </div>`;

  const upcoming = pending
    .slice()
    .sort((a, b) => (a.dueAt || 1e15) - (b.dueAt || 1e15))
    .slice(0, 6);

  const upList = upcoming.length
    ? `<div class="card pad-0"><div class="rows">${upcoming.map((t) => todoRow(t)).join('')}</div></div>`
    : `<div class="card"><div class="muted" style="text-align:center;padding:12px 0">当前没有待提交作业，全部搞定了 🎉</div></div>`;

  const recentCourses = courses().slice(0, 4);
  const courseGrid = recentCourses.length
    ? `<div class="grid-cards">${recentCourses.map(courseCard).join('')}</div>`
    : '';

  const latest = notices().slice(0, 5);
  const noticeList = latest.length
    ? `<div class="card pad-0"><div class="rows">${latest.map(noticeRow).join('')}</div></div>`
    : `<div class="card"><div class="muted" style="text-align:center;padding:12px 0">暂无新消息</div></div>`;

  return `${stats}
    <div class="section-title">近期要交的作业 <span class="muted">${pending.length ? `点击直接查看原题与图片` : ''}</span>
      ${undownloaded.length ? `<span class="title-actions"><button class="btn xs soft" data-act="dl-all-new">↓ 一键下载 ${undownloaded.length} 个未下课件</button></span>` : ''}
    </div>
    ${upList}
    <div class="section-title">焦点课程 <span class="title-actions"><button class="btn xs ghost" data-act="goto-courses">全部 ${courses().length} 门 →</button></span></div>
    ${courseGrid}
    <div class="section-title">最新平台动态</div>
    ${noticeList}`;
}

function todoRow(t) {
  const st = hwState(t);
  const meta = HW_META[st];
  const sub = t.submission || {};
  const l = sub.latest || {};
  const bits = [];
  if (t.courseName) bits.push(t.courseName);
  if (t.moduleName) bits.push(t.moduleName);
  if (t.dueAt) bits.push(`截止 ${fmtShort(t.dueAt)}`);
  if (st === 'pending' && t.dueAt) bits.push(remain(t.dueAt));
  if (sub.count) bits.push(`已交 ${sub.count} 次`);

  const badges = [];
  if (t.hasImages) badges.push('<span class="tag purple" title="包含原题图片">题图</span>');
  if (t.hasMath) badges.push('<span class="tag gray" title="包含数学公式">公式</span>');
  if (t.attachCount) badges.push(`<span class="tag blue" title="教师提供了 ${t.attachCount} 个附件/题单">附件 ${t.attachCount}</span>`);
  if (l.score != null) badges.push(`<span class="tag green">${esc(l.score)} 分</span>`);

  const archived = archivedHwRec(t.id);
  const dlBtn = archived
    ? `<button class="btn xs ghost" data-act="open-path" data-path="${esc(archived.path || '')}" title="打开已整理的本地作业文件夹">✓ 已整理</button>
       <button class="btn xs ghost" data-act="hw-dl-one" data-id="${esc(t.id)}" title="重新整理下载原题+附件+答案+提交">更新</button>`
    : `<button class="btn xs soft" data-act="hw-dl-one" data-id="${esc(t.id)}" title="一键整理下载本题（原题HTML+题图+附件+匹配答案+我的提交）">↓ 下载</button>`;

  return `<div class="row" data-act="open-hw" data-id="${esc(t.id)}">
    <span class="dot-mark ${st === 'pending' ? 'blue' : st === 'missing' ? 'red' : 'green'}"></span>
    <div class="row-main">
      <div class="row-title">${esc(t.title)}</div>
      <div class="row-meta">${bits.map((b) => `<span>${esc(b)}</span>`).join('')}</div>
    </div>
    <div class="row-right">
      ${badges.join('')}
      ${dlBtn}
      <span class="tag ${meta.tag}">${meta.label}</span>
    </div>
  </div>`;
}

function courseCard(c) {
  const hwAll = assignments().filter((t) => String(t.courseId) === String(c.id));
  const pendingCount = hwAll.filter((t) => hwState(t) === 'pending').length;
  const flAll = files().filter((f) => String(f.courseId) === String(c.id));
  const h = hueOf(c.id);
  const monogram = String(c.name || '课').replace(/^[0-9a-zA-Z\s\-_()（）【】]+/, '')[0] || String(c.name || '课')[0];
  const coverStyle = c.cover
    ? `style="background-image:linear-gradient(180deg,rgba(15,23,42,0.18),rgba(15,23,42,0.52)),url('${esc(c.cover)}')"`
    : `style="background:linear-gradient(135deg, hsl(${h} 62% 46%), hsl(${(h + 34) % 360} 68% 34%))"`;
  const prog = Number(c.progress) || 0;

  return `<div class="course-card" data-act="open-course" data-id="${esc(c.id)}">
    <div class="course-cover" ${coverStyle}>
      <div class="course-monogram">${esc(monogram)}</div>
      ${pendingCount ? `<span class="course-pending-chip">${pendingCount} 项待交</span>` : ''}
    </div>
    <div class="course-body">
      <div class="course-name">${esc(c.name)}</div>
      <div class="course-meta">
        ${c.teacher ? `<span>${esc(c.teacher)}</span>` : '<span>教师未标注</span>'}
      </div>
      ${prog > 0 ? `<div class="course-progress"><i style="width:${Math.min(100, prog)}%"></i></div>` : ''}
      <div class="course-counts">
        <span>${hwAll.length} 项作业</span>
        <span>·</span>
        <span>${flAll.length} 份资料</span>
      </div>
    </div>
  </div>`;
}

function noticeRow(n) {
  return `<div class="row" data-act="open-notice" data-id="${esc(n.id)}">
    <span class="dot-mark ${n.unread ? 'blue' : 'gray'}"></span>
    <div class="row-main">
      <div class="row-title">${esc(n.title)}</div>
      <div class="row-meta">
        ${n.courseName ? `<span>${esc(n.courseName)}</span>` : ''}
        <span>${esc(n.typeText || '动态')}</span>
        <span>${esc(fmtShort(n.time))}</span>
      </div>
    </div>
    ${n.unread ? '<span class="tag blue">未读</span>' : ''}
  </div>`;
}

/* ----- 2. 课程列表与课程详情 ----- */
function renderCourses() {
  const list = courses().filter((c) => match(S.q, c.name, c.teacher, c.code));
  if (!list.length) {
    if (S.q) return emptyState('没有匹配的课程', `没有找到包含「${S.q}」的课程。`);
    return courses().length ? emptyState('没有课程', '请尝试重新同步。', '<button class="btn primary" data-act="sync">立即同步</button>') : loginCta();
  }
  return `<div class="grid-cards">${list.map(courseCard).join('')}</div>`;
}

function renderBatchStrip(visibleFiles) {
  const selectedList = files().filter((f) => S.selectedFiles.has(String(f.id)) && isFileDownloadable(f));
  if (!selectedList.length) return '';
  const totalBytes = selectedList.reduce((acc, f) => acc + (Number(f.sizeBytes) || 0), 0);
  const downloadableVisible = visibleFiles.filter(isFileDownloadable);

  return `<div class="batch-strip">
    <span>已勾选 <strong>${selectedList.length}</strong> 个文件${totalBytes ? `（共 ${esc(sizeText(totalBytes))}）` : ''}</span>
    <div style="flex:1"></div>
    <button class="btn sm ghost" data-act="select-visible-new" data-ids="${esc(JSON.stringify(downloadableVisible.filter((f) => !isDownloadedFile(f)).map((f) => f.id)))}">仅选未下载</button>
    <button class="btn sm ghost" data-act="select-visible-all" data-ids="${esc(JSON.stringify(downloadableVisible.map((f) => f.id)))}">全选当前可下载 (${downloadableVisible.length})</button>
    <button class="btn sm ghost" data-act="select-clear">取消选择</button>
    <button class="btn sm primary" data-act="dl-selected">↓ 立即下载所选 (${selectedList.length})</button>
  </div>`;
}

function renderCourseDetail(courseId) {
  const c = courses().find((x) => String(x.id) === String(courseId));
  if (!c) return emptyState('课程不存在', '可能已不在当前学期列表。', '<button class="btn" data-act="back-courses">返回课程</button>');

  const hw = assignments().filter((t) => String(t.courseId) === String(courseId) && match(S.q, t.title, t.moduleName));
  const fl = files().filter((f) => String(f.courseId) === String(courseId) && match(S.q, f.title, f.moduleName, f.chapter));
  const pending = hw.filter((t) => hwState(t) === 'pending');

  const downloadableFl = fl.filter(isFileDownloadable);
  const undownloadedFl = downloadableFl.filter((f) => !isDownloadedFile(f));
  const previewOnlyFl = fl.filter((f) => f.type !== 'page' && !isFileDownloadable(f));

  const chapters = new Map();
  for (const t of hw) {
    const k = t.moduleName || '未归类章节';
    if (!chapters.has(k)) chapters.set(k, { hw: [], files: [] });
    chapters.get(k).hw.push(t);
  }
  for (const f of fl) {
    const k = f.moduleName || f.chapter || '未归类章节';
    if (!chapters.has(k)) chapters.set(k, { hw: [], files: [] });
    chapters.get(k).files.push(f);
  }

  const stat = `<div class="stats" style="grid-template-columns:repeat(4,1fr);margin-bottom:10px">
    <div class="stat"><b>${hw.length}</b><span>课程作业</span></div>
    <div class="stat ${pending.length ? 'hi' : ''}"><b>${pending.length}</b><span>待提交</span></div>
    <div class="stat"><b>${downloadableFl.length}</b><span>可下载课件（未下 ${undownloadedFl.length}）</span></div>
    <div class="stat"><b>${previewOnlyFl.length}</b><span>仅在线预览课件</span></div>
  </div>`;

  const chapterHtml = [...chapters.entries()]
    .sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'zh'))
    .map(([name, g]) => {
      const rows = g.hw.map((t) => todoRow(t)).join('');
      const fileRows = g.files.map((f) => fileRow(f)).join('');
      const dlable = g.files.filter(isFileDownloadable);
      if (!rows && !fileRows) return '';
      return `<div class="section-title">${esc(name)} <span class="muted">${g.hw.length + g.files.length} 项</span>
          <span class="title-actions">
            ${dlable.length ? `<button class="btn xs ghost" data-act="select-group" data-ids="${esc(JSON.stringify(dlable.map((f) => f.id)))}">勾选本章 (${dlable.length})</button>` : ''}
            ${dlable.length ? `<button class="btn xs soft" data-act="dl-batch" data-refs="${esc(JSON.stringify(dlable.map((f) => ({ kind: 'file', id: f.id }))))}">↓ 下载本章 (${dlable.length})</button>` : ''}
          </span>
        </div>
        <div class="card pad-0"><div class="rows">${rows}${fileRows}</div></div>`;
    })
    .join('');

  const toolbar = `<div class="toolbar">
    <button class="btn sm ghost" data-act="back-courses">← 返回全部课程</button>
    <div class="spacer"></div>
    ${undownloadedFl.length ? `<button class="btn sm primary" data-act="dl-batch" data-refs="${esc(JSON.stringify(undownloadedFl.map((f) => ({ kind: 'file', id: f.id }))))}">↓ 一键下载未下课件 (${undownloadedFl.length})</button>` : ''}
    ${downloadableFl.length ? `<button class="btn sm" data-act="select-visible-all" data-ids="${esc(JSON.stringify(downloadableFl.map((f) => f.id)))}">全选本课可下载 (${downloadableFl.length})</button>` : ''}
    <button class="btn sm ghost" data-act="open-dl-dir">下载目录</button>
    ${c.url ? `<button class="btn sm ghost" data-act="open-url" data-url="${esc(c.url)}">平台课程页 ↗</button>` : ''}
  </div>`;

  return `${toolbar}<div id="batchStripSlot">${renderBatchStrip(fl)}</div>${stat}${chapterHtml || emptyState('这门课暂无内容', '尝试同步一次或到平台查看。')}`;
}

/* ----- 3. 作业页 ----- */
function renderAssignments() {
  const all = assignments();
  if (!all.length) {
    return courses().length
      ? emptyState('还没有作业数据', '点左下角「立即同步」拉取全部课程作业与提交记录。', '<button class="btn primary" data-act="sync">立即同步</button>')
      : loginCta();
  }

  const cnt = (k) => all.filter((t) => hwState(t) === k).length;
  const filters = [
    ['all', `全部 ${all.length}`],
    ['pending', `待交 ${cnt('pending')}`],
    ['missing', `逾期未交 ${cnt('missing')}`],
    ['submitted', `已交 ${cnt('submitted')}`],
  ];

  let list = all.slice();
  if (S.hwFilter !== 'all') list = list.filter((t) => hwState(t) === S.hwFilter);
  if (S.hwCourse) list = list.filter((t) => String(t.courseId) === String(S.hwCourse));
  if (S.q) list = list.filter((t) => match(S.q, t.title, t.courseName, t.moduleName));

  const courseOpts = [...new Set(all.map((t) => t.courseId))]
    .map((id) => ({ id, name: courseName(id) || '未知课程' }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh'));

  // 统计当前筛选范围内的作业 ID 及参考答案文件数
  const visibleTodoIds = list.map((t) => String(t.id));
  const scopeCourseIds = S.hwCourse ? [String(S.hwCourse)] : [];
  const scopeAnswers = answerFilesOfCourse(S.hwCourse || '');

  const toolbar = `<div class="toolbar">
    <div class="segmented">
      ${filters.map(([k, label]) => `<button class="${S.hwFilter === k ? 'active' : ''}" data-act="hw-filter" data-value="${k}">${label}</button>`).join('')}
    </div>
    <select class="input" id="hwCourse" style="width:195px" data-act="hw-course">
      <option value="">全部课程 (${courseOpts.length})</option>
      ${courseOpts.map((c) => `<option value="${esc(c.id)}" ${String(S.hwCourse) === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
    </select>
    <div class="segmented">
      <button class="${S.hwGroup === 'course' ? 'active' : ''}" data-act="hw-group" data-value="course">按课程</button>
      <button class="${S.hwGroup === 'chapter' ? 'active' : ''}" data-act="hw-group" data-value="chapter">按章节</button>
    </div>
    <div class="spacer"></div>
    ${visibleTodoIds.length ? `<button class="btn sm primary" data-act="hw-dl-batch" data-ids="${esc(JSON.stringify(visibleTodoIds))}" title="按「作业整理/课程名/作业名」结构一键下载原题HTML、题图、题目附件、作业答案与我的提交">↓ 整理下载作业+答案 (${visibleTodoIds.length})</button>` : ''}
    ${scopeAnswers.length ? `<button class="btn sm soft" data-act="hw-dl-answers" data-courses="${esc(JSON.stringify(scopeCourseIds))}" title="仅一键下载已发布的作业参考答案并按课程归档">↓ 仅下作业答案 (${scopeAnswers.length})</button>` : ''}
    <button class="btn sm ghost" data-act="hw-export">导出 CSV/JSON</button>
  </div>`;

  if (!list.length) return toolbar + emptyState('没有符合筛选条件的作业', '切换上方状态或课程试试。');

  const order = { pending: 0, missing: 1, submitted: 2 };
  const byCourse = new Map();
  for (const t of list) {
    const k = t.courseName || '未知课程';
    if (!byCourse.has(k)) byCourse.set(k, []);
    byCourse.get(k).push(t);
  }

  const body = [...byCourse.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], 'zh'))
    .map(([name, items]) => {
      items.sort((a, b) => order[hwState(a)] - order[hwState(b)] || (a.dueAt || 1e15) - (b.dueAt || 1e15));
      const pendingN = items.filter((t) => hwState(t) === 'pending').length;
      const missingN = items.filter((t) => hwState(t) === 'missing').length;
      const label = [pendingN ? `${pendingN} 待交` : '', missingN ? `${missingN} 逾期` : `共 ${items.length} 项`].filter(Boolean).join(' · ');

      const courseIdForGroup = String((items[0] && items[0].courseId) || '');
      const courseTodoIds = items.map((t) => String(t.id));
      const courseAnsList = courseIdForGroup ? answerFilesOfCourse(courseIdForGroup) : [];
      const groupActions = `<span class="title-actions">
        <button class="btn xs soft" data-act="hw-dl-batch" data-ids="${esc(JSON.stringify(courseTodoIds))}" title="按作业分目录整理下载本课全部作业、附件、答案与提交">↓ 整理下载本课 (${courseTodoIds.length})</button>
        ${courseAnsList.length ? `<button class="btn xs ghost" data-act="hw-dl-answers" data-courses="${esc(JSON.stringify([courseIdForGroup]))}" title="一键下载本课全部作业参考答案">↓ 本课答案 (${courseAnsList.length})</button>` : ''}
      </span>`;

      if (S.hwGroup === 'chapter') {
        const byCh = new Map();
        for (const t of items) {
          const k = t.moduleName || '未归类章节';
          if (!byCh.has(k)) byCh.set(k, []);
          byCh.get(k).push(t);
        }
        const inner = [...byCh.entries()]
          .map(
            ([ch, arr]) => `<div class="section-title" style="margin:12px 0 7px">${esc(ch)} <span class="muted">${arr.length} 项</span></div>
              <div class="card pad-0"><div class="rows">${arr.map(todoRow).join('')}</div></div>`
          )
          .join('');
        return `<div class="section-title">${esc(name)} <span class="muted">${label}</span>${groupActions}</div>${inner}`;
      }

      return `<div class="section-title">${esc(name)} <span class="muted">${label}</span>${groupActions}</div>
        <div class="card pad-0"><div class="rows">${items.map(todoRow).join('')}</div></div>`;
    })
    .join('');

  return toolbar + body;
}

/* ----- 4. 课件资料页（多选批量下载 + 状态/类型三维筛选） ----- */
function renderMaterials() {
  const all = files();
  if (!all.length) {
    return courses().length
      ? emptyState('还没有课件资料', '点击左下角「立即同步」拉取各门课程的章节资料。', '<button class="btn primary" data-act="sync">立即同步</button>')
      : loginCta();
  }

  let base = all.slice();
  if (S.matCourse) base = base.filter((f) => String(f.courseId) === String(S.matCourse));
  if (S.q) base = base.filter((f) => match(S.q, f.title, f.courseName, f.moduleName, f.chapter));

  // 类型过滤
  if (S.matType !== 'all') {
    base = base.filter((f) => {
      const cat = extCategory(f.type, f.type === 'page').cls;
      if (S.matType === 'pdf') return cat === 'pdf';
      if (S.matType === 'ppt') return cat === 'ppt';
      if (S.matType === 'doc') return cat === 'doc' || cat === 'xls';
      return cat !== 'pdf' && cat !== 'ppt' && cat !== 'doc' && cat !== 'xls';
    });
  }

  const cntAll = base.length;
  const cntTodo = base.filter((f) => isFileDownloadable(f) && !isDownloadedFile(f)).length;
  const cntDone = base.filter((f) => isDownloadedFile(f)).length;
  const cntPreview = base.filter((f) => !isFileDownloadable(f)).length;

  let list = base;
  if (S.matStatus === 'todo') list = base.filter((f) => isFileDownloadable(f) && !isDownloadedFile(f));
  else if (S.matStatus === 'done') list = base.filter((f) => isDownloadedFile(f));
  else if (S.matStatus === 'preview') list = base.filter((f) => !isFileDownloadable(f));

  const courseOpts = [...new Set(all.map((f) => f.courseId))]
    .map((id) => ({ id, name: courseName(id) || '未知课程' }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh'));

  const downloadableInList = list.filter(isFileDownloadable);
  const undownloadedInList = downloadableInList.filter((f) => !isDownloadedFile(f));

  const statusFilters = [
    ['all', `全部 ${cntAll}`],
    ['todo', `未下载 ${cntTodo}`],
    ['done', `已下载 ${cntDone}`],
    ['preview', `仅预览 ${cntPreview}`],
  ];

  const typeFilters = [
    ['all', '全部格式'],
    ['pdf', 'PDF'],
    ['ppt', 'PPT'],
    ['doc', '文档/表格'],
    ['other', '其他'],
  ];

  const toolbar = `<div class="toolbar">
    <select class="input" id="matCourse" style="width:195px" data-act="mat-course">
      <option value="">全部课程 (${courseOpts.length})</option>
      ${courseOpts.map((c) => `<option value="${esc(c.id)}" ${String(S.matCourse) === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
    </select>
    <div class="segmented">
      ${statusFilters.map(([k, label]) => `<button class="${S.matStatus === k ? 'active' : ''}" data-act="mat-status" data-value="${k}">${label}</button>`).join('')}
    </div>
    <div class="segmented">
      ${typeFilters.map(([k, label]) => `<button class="${S.matType === k ? 'active' : ''}" data-act="mat-type" data-value="${k}">${label}</button>`).join('')}
    </div>
    <div class="spacer"></div>
    ${downloadableInList.length ? `<button class="btn sm ghost" data-act="select-visible-all" data-ids="${esc(JSON.stringify(downloadableInList.map((f) => f.id)))}">全选可下载 (${downloadableInList.length})</button>` : ''}
    ${undownloadedInList.length ? `<button class="btn sm primary" data-act="dl-batch" data-refs="${esc(JSON.stringify(undownloadedInList.map((f) => ({ kind: 'file', id: f.id }))))}">↓ 一键下载未下 (${undownloadedInList.length})</button>` : ''}
    <button class="btn sm ghost" data-act="open-dl-dir">打开目录</button>
  </div>`;

  if (!list.length) return `${toolbar}<div id="batchStripSlot">${renderBatchStrip(list)}</div>${emptyState('没有符合条件的课件', '切换状态或文件格式筛选试试。')}`;

  const groups = new Map();
  for (const f of list) {
    const k = f.courseName || '未知课程';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }

  const body = [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], 'zh'))
    .map(([name, arr]) => {
      const sorted = arr.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      const dlable = sorted.filter(isFileDownloadable);
      const undl = dlable.filter((f) => !isDownloadedFile(f));
      const previewN = sorted.length - dlable.length;
      const allGroupSelected = dlable.length > 0 && dlable.every((f) => S.selectedFiles.has(String(f.id)));

      const subInfo = [
        dlable.length ? `${dlable.length} 可下` : '',
        previewN ? `${previewN} 仅预览` : '',
      ].filter(Boolean).join(' · ');

      return `<div class="section-title">
          <span>${esc(name)}</span>
          <span class="muted">${subInfo}</span>
          <span class="title-actions">
            ${dlable.length ? `<button class="btn xs ghost" data-act="select-group" data-ids="${esc(JSON.stringify(dlable.map((f) => f.id)))}">${allGroupSelected ? '取消本课选择' : `勾选本课 (${dlable.length})`}</button>` : ''}
            ${undl.length ? `<button class="btn xs soft" data-act="dl-batch" data-refs="${esc(JSON.stringify(undl.map((f) => ({ kind: 'file', id: f.id }))))}">↓ 下载未下 (${undl.length})</button>` : dlable.length ? '<span class="tag green">本课已全部下载</span>' : ''}
          </span>
        </div>
        <div class="card pad-0"><div class="rows">${sorted.map((f) => fileRow(f)).join('')}</div></div>`;
    })
    .join('');

  return `${toolbar}<div id="batchStripSlot">${renderBatchStrip(list)}</div>${body}`;
}

/* ----- 5. 消息页 ----- */
function renderInbox() {
  const all = notices();
  if (!all.length) {
    return emptyState('暂无平台通知', '同步后将展示课程作业发布、资料上传与成绩更新动态。', '<button class="btn primary" data-act="sync">立即同步</button>');
  }
  const list = S.q ? all.filter((n) => match(S.q, n.title, n.courseName, n.typeText)) : all;
  const unread = all.filter((n) => n.unread).length;

  const merged = [];
  const index = new Map();
  for (const n of list) {
    const k = `${n.courseId || n.courseName}|${n.title}`;
    if (index.has(k)) {
      const it = index.get(k);
      it.count += 1;
      if (n.unread) it.unread = true;
      continue;
    }
    const item = { ...n, count: 1, key: k };
    index.set(k, item);
    merged.push(item);
  }

  const toolbar = `<div class="toolbar">
    <span class="muted" style="font-size:12.5px">合并后 ${merged.length} 条动态（原始 ${all.length} 条）· 未读 ${unread}</span>
    <div class="spacer"></div>
  </div>`;

  const rows = merged
    .map(
      (n) => `<div class="row" data-act="open-notice" data-id="${esc(n.id)}">
        <span class="dot-mark ${n.unread ? 'blue' : 'gray'}"></span>
        <div class="row-main">
          <div class="row-title">${esc(n.title)}${n.count > 1 ? ` <span class="tag gray">×${n.count}</span>` : ''}</div>
          <div class="row-meta">
            ${n.courseName ? `<span>${esc(n.courseName)}</span>` : ''}
            <span>${esc(n.typeText || '动态')}</span>
            <span>${esc(fmt(n.time))}</span>
          </div>
        </div>
        ${n.unread ? '<span class="tag blue">未读</span>' : ''}
      </div>`
    )
    .join('');

  return `${toolbar}<div class="card pad-0"><div class="rows">${rows}</div></div>`;
}

/* ----- 6. 偏好设置页 ----- */
function renderSettings() {
  const s = Settings();
  const r = Runtime();
  const pwdBad = s.hasPassword && s.passwordUsable === false;
  const themePref = currentThemeSetting();

  const appearance = `<div class="card">
    <div class="section-title" style="margin-top:0">界面主题与窗口</div>
    <div class="field">
      <label>主题外观</label>
      <div class="control">
        <div class="segmented">
          <button class="${themePref === 'light' ? 'active' : ''}" data-act="set-theme" data-value="light">☀ 浅色主题</button>
          <button class="${themePref === 'dark' ? 'active' : ''}" data-act="set-theme" data-value="dark">🌙 深色主题</button>
          <button class="${themePref === 'system' ? 'active' : ''}" data-act="set-theme" data-value="system">🖥 跟随系统</button>
        </div>
      </div>
    </div>
    <div class="field">
      <label>关闭按钮</label>
      <div class="control"><label class="switch"><input type="checkbox" id="fTray" ${s.closeToTray ? 'checked' : ''} /><span class="track"></span>关闭主窗口时最小化到系统托盘</label></div>
    </div>
    <div class="field">
      <label>开机自启</label>
      <div class="control"><label class="switch"><input type="checkbox" id="fLogin" ${s.openAtLogin ? 'checked' : ''} /><span class="track"></span>登录 Windows 时自动启动</label></div>
    </div>
    <div class="field">
      <label>兼容渲染</label>
      <div class="control"><label class="switch"><input type="checkbox" id="fCompat" ${s.compatMode ? 'checked' : ''} /><span class="track"></span>关闭 GPU 加速（仅远程桌面/花屏时开启）</label></div>
    </div>
    <div class="field">
      <label></label>
      <div class="control"><button class="btn sm" data-act="save-ui">保存窗口设置</button></div>
    </div>
  </div>`;

  const account = `<div class="card">
    <div class="section-title" style="margin-top:0">统一身份认证账号</div>
    ${pwdBad ? '<div class="note warn">本地保存的密码需要重新输入一次以完成升级加密。</div>' : ''}
    <div class="field">
      <label>学号</label>
      <div class="control"><input class="input" id="fUsername" value="${esc(s.username || '')}" placeholder="厦门大学统一身份认证学号" /></div>
    </div>
    <div class="field">
      <label>密码</label>
      <div class="control">
        <input class="input" id="fPassword" type="password" placeholder="${s.hasPassword && !pwdBad ? '已加密保存，留空表示不修改' : '请输入统一身份认证密码'}" />
      </div>
    </div>
    <div class="field">
      <label>自动续期</label>
      <div class="control">
        <label class="switch"><input type="checkbox" id="fAutoLogin" ${s.autoLogin !== false ? 'checked' : ''} /><span class="track"></span>会话过期时自动静默重登</label>
      </div>
    </div>
    <div class="field">
      <label></label>
      <div class="control">
        <button class="btn primary sm" data-act="save-login">保存并同步</button>
        <button class="btn sm" data-act="manual-login">手动登录窗口</button>
        <button class="btn sm ghost" data-act="logout">退出账号</button>
      </div>
    </div>
    <div class="note">凭据使用 AES-256-GCM 仅加密存储于本机用户目录，绝不上传任何第三方服务器；在机房或公共电脑上使用后请点击「退出账号」。</div>
  </div>`;

  const lastLog = (D().syncLog || [])[0];
  const sync = `<div class="card">
    <div class="section-title" style="margin-top:0">极速增量同步</div>
    <div class="field">
      <label>定时同步</label>
      <div class="control">
        <select class="input" id="fInterval" style="width:160px">
          ${[
            [0, '关闭自动同步'],
            [15, '每 15 分钟'],
            [30, '每 30 分钟'],
            [60, '每 1 小时'],
            [180, '每 3 小时'],
          ]
            .map(([v, t]) => `<option value="${v}" ${Number(s.autoSyncMinutes) === v ? 'selected' : ''}>${t}</option>`)
            .join('')}
        </select>
      </div>
    </div>
    <div class="field">
      <label>启动时刷新</label>
      <div class="control"><label class="switch"><input type="checkbox" id="fSyncOnStart" ${s.syncOnStart ? 'checked' : ''} /><span class="track"></span>打开应用后自动增量同步</label></div>
    </div>
    <div class="field">
      <label>上次同步</label>
      <div class="control"><span class="muted" style="font-size:12.5px">${D().updatedAt ? fmt(D().updatedAt) : '尚未同步'}${lastLog && lastLog.cost ? `（耗时 ${(lastLog.cost / 1000).toFixed(1)}s）` : ''}</span></div>
    </div>
    <div class="field">
      <label></label>
      <div class="control">
        <button class="btn sm" data-act="save-sync">保存同步策略</button>
        <button class="btn sm soft" data-act="sync-deep" title="强制重新核对全部历史已截止作业的提交记录">全量深度同步</button>
      </div>
    </div>
  </div>`;

  const dlCount = Object.keys(DLrec()).length;
  const downloads = `<div class="card">
    <div class="section-title" style="margin-top:0">下载与本地归档</div>
    <div class="field">
      <label>存储目录</label>
      <div class="control">
        <span class="muted" style="font-size:12px;word-break:break-all;flex:1">${esc(r.downloadDir || '')}</span>
        <button class="btn sm" data-act="pick-dl-dir">更改目录</button>
      </div>
    </div>
    <div class="field">
      <label>本地文件</label>
      <div class="control">
        <span class="muted" style="font-size:12.5px">已归档 ${dlCount} 个文件</span>
        <button class="btn sm ghost" data-act="open-dl-dir">打开下载文件夹</button>
      </div>
    </div>
    <div class="note">自动按「课件 / 作业附件 / 我的提交」及课程名分目录归档；批量下载会自动跳过老师未开放下载（仅在线预览）的文件。</div>
  </div>`;

  const mcp = `<div class="card">
    <div class="section-title" style="margin-top:0">MCP AI 接入服务</div>
    <div class="field">
      <label>启用服务</label>
      <div class="control"><label class="switch"><input type="checkbox" id="fMcp" ${s.mcpEnabled ? 'checked' : ''} /><span class="track"></span>允许外部 AI Agent 读取课程与待办</label></div>
    </div>
    <div class="field">
      <label>监听端口</label>
      <div class="control">
        <input class="input" id="fMcpPort" type="number" value="${esc(s.mcpPort || 39271)}" style="width:120px" />
        <button class="btn sm" data-act="restart-mcp">应用并重启</button>
        <button class="btn sm ghost" data-act="copy-mcp">复制配置 JSON</button>
      </div>
    </div>
    <div class="field">
      <label>运行状态</label>
      <div class="control"><span class="muted" style="font-size:12.5px">${r.mcpRunning ? `运行中 · ${esc(r.mcpUrl || '')}` : '未运行'}</span></div>
    </div>
  </div>`;

  const data = `<div class="card">
    <div class="section-title" style="margin-top:0">数据维护（v${esc(r.version || '3.0.0')}）</div>
    <div class="field">
      <label>缓存路径</label>
      <div class="control"><span class="muted" style="font-size:12px;word-break:break-all">${esc(r.dataPath || '')}</span></div>
    </div>
    <div class="field">
      <label>操作</label>
      <div class="control">
        <button class="btn sm" data-act="hw-export">导出作业台账</button>
        <button class="btn sm ghost" data-act="open-folder">打开缓存目录</button>
        <button class="btn sm danger" data-act="clear-data">清空本地缓存</button>
      </div>
    </div>
    <div class="note">非官方学习辅助工具（遵循不可商用协议 Non-Commercial License，严禁倒卖或商业捆绑），与厦门大学及数字化教学平台官方无任何隶属或授权关系。仅供本人账号本地同步课程与待办使用。</div>
  </div>`;

  return `<div class="settings-grid">${appearance}${account}${sync}${downloads}${mcp}${data}</div>`;
}

/* ---------------- 宽幅作业阅读器抽屉（核心：富文本+图片+公式+PDF内联预览） ---------------- */
async function openHomework(id) {
  const t = assignments().find((x) => String(x.id) === String(id));
  if (!t) return;
  const st = hwState(t);
  const meta = HW_META[st];
  const sub = t.submission || {};
  const l = sub.latest || {};

  const detail = (await window.xmu.homeworkDetail(id)) || {};
  const richDesc = window.XmuMath ? window.XmuMath.renderMathInHtml(detail.descriptionHtml || '') : (detail.descriptionHtml || '');
  const richRefAns = window.XmuMath ? window.XmuMath.renderMathInHtml(detail.referenceAnswerHtml || '') : (detail.referenceAnswerHtml || '');
  const teacherFiles = detail.attachments || [];
  const answerFiles = detail.answerFiles || [];
  const myFiles = detail.mine || [];
  const actUrl = detail.url || t.url || '';
  const archived = archivedHwRec(t.id);

  const hasImgs = /<img\b/i.test(richDesc);
  const previewableTeacher = teacherFiles.find((a) => a.canInlinePreview);

  const feedbackHtml =
    l.score != null || l.comment
      ? `<div class="teacher-feedback">
          <div>
            <div style="font-size:12px;font-weight:600;color:var(--green-text)">教师批阅结果</div>
            <div style="margin-top:3px;font-size:13.5px">${l.comment ? `评语：${esc(l.comment)}` : '已评分，暂无文字评语'}</div>
          </div>
          ${l.score != null ? `<div class="score-big">${esc(l.score)} 分</div>` : ''}
        </div>`
      : '';

  const ribbon = `<div class="meta-ribbon">
    <div class="meta-item"><span>截止：</span><b>${esc(fmt(t.dueAt))}</b>${st === 'pending' && t.dueAt ? ` <span class="tag blue">${esc(remain(t.dueAt))}</span>` : ''}</div>
    ${t.startAt ? `<div class="meta-item"><span>发布：</span><b>${esc(fmtShort(t.startAt))}</b></div>` : ''}
    <div class="meta-item"><span>提交：</span><b>${sub.count ? `已交 ${sub.count} 次（${fmtShort(l.submittedAt)}）` : '尚未提交'}</b></div>
    ${detail.scoreRule ? `<div class="meta-item"><span>计分：</span><b>${esc(detail.scoreRule)}</b></div>` : ''}
  </div>`;

  let problemSection = '';
  if (richDesc) {
    problemSection = `
      <div class="section-title" style="margin-top:0">
        <span>作业原题与说明</span>
        ${hasImgs ? `<span class="muted">点击图片可放大缩放</span>
          <span class="title-actions">
            <button class="btn xs ghost" data-act="toggle-paper-bg">${S.paperLightImg ? '题图衬底：白纸' : '题图衬底：透明'}</button>
          </span>` : ''}
      </div>
      <div class="rich-paper ${S.paperLightImg ? 'paper-light-img' : ''}" id="hwRichPaper">${richDesc}</div>
    `;
  } else if (teacherFiles.length) {
    problemSection = `
      <div class="attach-callout">
        <div>
          <strong>本题原题在教师附件中</strong>
          <div class="muted" style="font-size:12px;margin-top:2px">老师未填写文字题干，请直接预览或下载下方附件题单（如 ${esc(teacherFiles[0].name)}）。</div>
        </div>
        ${previewableTeacher ? `<button class="btn sm primary" data-act="inline-preview-attach" data-hw="${esc(t.id)}" data-idx="${previewableTeacher.idx}" data-kind="teacher">展开题单预览</button>` : ''}
      </div>
    `;
  } else {
    problemSection = `<div class="rich-paper"><span class="muted">老师未填写文字说明且无附件，可点击右下角「在平台打开」核对是否为在线答题活动。</span></div>`;
  }

  const body = `
    ${feedbackHtml}
    ${ribbon}
    ${problemSection}
    <div id="hwInlinePreviewSlot"></div>
    ${richRefAns ? `<div class="section-title">参考答案（平台文本）</div><div class="rich-paper ${S.paperLightImg ? 'paper-light-img' : ''}">${richRefAns}</div>` : ''}
    ${answerFiles.length ? `<div class="section-title">匹配的作业参考答案 <span class="muted">${answerFiles.length} 份</span>
        <span class="title-actions">
          <button class="btn xs soft" data-act="dl-batch" data-refs="${esc(JSON.stringify(answerFiles.map((f) => ({ kind: 'file', id: f.id }))))}">↓ 全部下载答案</button>
        </span>
      </div>
      <div class="file-list">${answerFiles.map((f) => {
        const badge = extCategory(f.ext);
        const key = f.key;
        DLOPT.set(key, { id: f.id, forbidden: !f.allowDownload, url: f.url, title: f.name, dlAct: 'dl-file', retryAct: 'dl-file', label: '下载' });
        return `<div class="file-row">
          <div class="file-badge ${badge.cls}">${esc(badge.label)}</div>
          <span class="file-name" title="${esc(f.name)}">${esc(f.name)}</span>
          <span class="file-size">${esc(sizeText(f.size))}</span>
          ${f.canInlinePreview ? `<button class="btn xs soft" data-act="preview-local-file" data-id="${esc(f.id)}">预览答案</button>` : ''}
          <span class="dl-cell" data-dlcell="${esc(key)}">${dlCellHtml(key)}</span>
        </div>`;
      }).join('')}</div>` : ''}
    ${teacherFiles.length ? `<div class="section-title">教师题目附件 <span class="muted">${teacherFiles.length} 个</span>
        <span class="title-actions">
          <button class="btn xs soft" data-act="dl-batch" data-refs="${esc(JSON.stringify(teacherFiles.map((_, i) => ({ kind: 'teacher', id: t.id, idx: i }))))}">↓ 全部下载</button>
        </span>
      </div>
      <div class="file-list">${teacherFiles.map((f, i) => attachRow(f, t.id, i, 'teacher', actUrl)).join('')}</div>` : ''}
    ${detail.submissionComment ? `<div class="section-title">我提交的在线作答内容</div><div class="rich-paper">${detail.submissionComment}</div>` : ''}
    ${myFiles.length ? `<div class="section-title">我提交的作业文件 <span class="muted">${myFiles.length} 个</span>
        <span class="title-actions">
          <button class="btn xs soft" data-act="dl-batch" data-refs="${esc(JSON.stringify(myFiles.map((_, i) => ({ kind: 'mine', id: t.id, idx: i }))))}">↓ 全部下载</button>
        </span>
      </div>
      <div class="file-list">${myFiles.map((f, i) => attachRow(f, t.id, i, 'mine', actUrl)).join('')}</div>` : ''}
  `;

  openSheet({
    drawer: true,
    title: t.title,
    subHtml: `<span class="tag ${meta.tag}">${meta.label}</span><span>${esc(t.courseName || '')}</span>${t.moduleName ? `<span>· ${esc(t.moduleName)}</span>` : ''}`,
    body,
    footer: `<button class="btn soft" data-act="hw-dl-one" data-id="${esc(t.id)}">↓ 整理下载本题全套</button>
      ${archived ? `<button class="btn ghost" data-act="open-path" data-path="${esc(archived.path || '')}">打开整理目录</button>` : ''}
      ${actUrl ? `<button class="btn primary" data-act="open-url" data-url="${esc(actUrl)}" data-title="${esc(t.title)}">在平台打开 / 提交作业 ↗</button>` : ''}
      <button class="btn" data-act="close-sheet">关闭</button>`,
  });

  // 如果题干为空且第 1 个教师附件是 PDF/图片题单，自动在抽屉里展开内联预览！
  if (!richDesc && previewableTeacher) {
    loadInlineAttachmentPreview(t.id, previewableTeacher.idx, 'teacher');
  }
}

async function loadInlineAttachmentPreview(todoId, idx, kind) {
  const slot = $('#hwInlinePreviewSlot');
  if (!slot) return;
  slot.innerHTML = `<div class="inline-preview-box"><div class="inline-preview-head"><span>正在加载题单预览…</span></div></div>`;
  const r = await window.xmu.previewFile({ kind, id: todoId, idx: Number(idx) || 0 });
  if (!r || !r.ok) {
    if (r && r.url) {
      slot.innerHTML = `<div class="inline-preview-box"><div class="inline-preview-head">
        <span>${esc((r && r.message) || '无法本地预览')}</span>
        <button class="btn xs primary" data-act="preview-online" data-url="${esc(r.url)}" data-title="在线查看">在内置窗口打开 ↗</button>
      </div></div>`;
    } else {
      slot.innerHTML = '';
      toast((r && r.message) || '加载预览失败', 'err');
    }
    return;
  }

  refreshAllDlCells();
  const isImg = /^(png|jpe?g|gif|webp|bmp|svg)$/i.test(r.ext || '');
  const isTxt = /^(txt|md)$/i.test(r.ext || '');
  const viewerHtml = isImg
    ? `<img class="inline-img-preview" src="${esc(r.fileUrl)}" alt="${esc(r.name)}" data-act="zoom-img" />`
    : `<iframe class="pdf-frame" src="${esc(r.fileUrl)}" title="${esc(r.name)}"></iframe>`;
  void isTxt;

  slot.innerHTML = `<div class="inline-preview-box">
    <div class="inline-preview-head">
      <span>📄 ${esc(r.name)}</span>
      <div style="display:flex;gap:6px">
        ${isImg ? `<button class="btn xs ghost" data-act="zoom-src" data-src="${esc(r.fileUrl)}" data-title="${esc(r.name)}">全屏放大</button>` : ''}
        <button class="btn xs ghost" data-act="dl-open" data-key="${esc(`${kind}:${todoId}:${idx}`)}">系统默认程序打开</button>
        <button class="btn xs ghost" data-act="close-inline-preview">收起预览</button>
      </div>
    </div>
    ${viewerHtml}
  </div>`;
  slot.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/* 独立课件快速内联预览抽屉（PDF / 图片课件免跳出直接看） */
async function previewCoursewareLocal(fileId) {
  const f = files().find((x) => String(x.id) === String(fileId));
  if (!f) return;
  if (!isFileDownloadable(f)) {
    window.xmu.openInApp(f.url, `${f.courseName} · ${f.title}`);
    return;
  }
  toast(`正在准备预览：${f.title}…`);
  const r = await window.xmu.previewFile({ kind: 'file', id: f.id });
  refreshAllDlCells();
  if (!r || !r.ok) {
    if (f.url) window.xmu.openInApp(f.url, `${f.courseName} · ${f.title}`);
    else toast((r && r.message) || '预览失败', 'err');
    return;
  }
  const isImg = /^(png|jpe?g|gif|webp|bmp|svg)$/i.test(r.ext || '');
  if (isImg) {
    openLightbox(r.fileUrl, f.title);
    return;
  }
  openSheet({
    drawer: true,
    title: f.title,
    sub: [f.courseName, f.moduleName || f.chapter, sizeText(f.size)].filter(Boolean).join(' · '),
    body: `<iframe class="pdf-frame" style="height:calc(100vh - 185px)" src="${esc(r.fileUrl)}"></iframe>`,
    footer: `<button class="btn" data-act="dl-open" data-key="${esc(keyOfFile(f.id))}">用系统阅读器打开</button>
      <button class="btn ghost" data-act="dl-reveal" data-key="${esc(keyOfFile(f.id))}">在文件夹中定位</button>
      <button class="btn primary" data-act="close-sheet">关闭</button>`,
  });
}

function openFileModal(id) {
  const f = files().find((x) => String(x.id) === String(id));
  if (!f) return;
  const isPage = f.type === 'page';
  const downloadable = isFileDownloadable(f);
  const key = keyOfFile(f.id);
  const v = dlView(key);

  const permLabel = isPage ? '课程在线页面' : downloadable ? '允许直接下载' : '老师未开放下载（支持在线预览）';

  const body = `<div class="kv-grid">
    <div class="kv"><span>文件名称</span><b>${esc(f.title)}</b></div>
    <div class="kv"><span>所属课程</span><b>${esc(f.courseName || '—')}</b></div>
    <div class="kv"><span>所属章节</span><b>${esc(f.moduleName || f.chapter || '—')}</b></div>
    <div class="kv"><span>文件大小</span><b>${esc(sizeText(f.size) || '—')}</b></div>
    <div class="kv"><span>下载权限</span><b>${esc(permLabel)}</b></div>
    <div class="kv"><span>更新时间</span><b>${esc(f.updatedAt ? fmt(f.updatedAt) : '—')}</b></div>
  </div>
  ${v.kind === 'done' ? `<div class="note">本地保存路径：${esc(v.path)}</div>` : downloadable ? `<div class="note">默认归档至：${esc(Runtime().downloadDir || '')}\\课件\\${esc(f.courseName || '未分类课程')}</div>` : `<div class="note warn">平台接口返回 allow_download=false，无法直接导出源文件，点击下方「在线预览」可在内置窗口通过平台 WPS 阅读器直接查看。</div>`}
  `;

  let primary = '';
  if (isPage || !downloadable) {
    primary = `<button class="btn primary" data-act="preview-online" data-url="${esc(f.url)}" data-title="${esc(f.title)}">👁 在内置窗口在线预览 ↗</button>`;
  } else if (v.kind === 'done') {
    primary = `<button class="btn primary" data-act="dl-open" data-key="${esc(key)}">打开本地文件</button>
      <button class="btn" data-act="dl-reveal" data-key="${esc(key)}">定位到文件夹</button>`;
  } else {
    primary = `<button class="btn primary" data-act="dl-file" data-id="${esc(f.id)}">↓ 立即下载</button>
      <button class="btn" data-act="preview-online" data-url="${esc(f.url)}" data-title="${esc(f.title)}">在平台查看 ↗</button>`;
  }

  openSheet({
    title: f.title,
    sub: f.courseName || '',
    body,
    footer: `${primary}<button class="btn ghost" data-act="close-sheet">关闭</button>`,
  });
}

function openNotice(id) {
  const n = notices().find((x) => String(x.id) === String(id));
  if (!n) return;
  const body = `<div class="kv-grid">
    <div class="kv"><span>类型</span><b>${esc(n.typeText || '动态')}</b></div>
    <div class="kv"><span>课程</span><b>${esc(n.courseName || '—')}</b></div>
    <div class="kv"><span>时间</span><b>${esc(fmt(n.time))}</b></div>
    <div class="kv"><span>状态</span><b>${n.unread ? '未读' : '已读'}</b></div>
  </div>
  ${n.body ? `<div class="rich-paper" style="margin-bottom:12px">${esc(n.body)}</div>` : ''}
  ${n.files && n.files.length ? `<div class="section-title">关联附件</div><div class="file-list">${n.files
    .map((f) => {
      const b = extCategory((f.name || '').split('.').pop());
      return `<div class="file-row"><div class="file-badge ${b.cls}">${esc(b.label)}</div><span class="file-name">${esc(f.name)}</span><span class="file-size">${esc(sizeText(f.size))}</span></div>`;
    })
    .join('')}</div>` : ''}
  <div class="note">点击下方按钮可在内置窗口直接跳转到该通知对应的课程活动。</div>`;

  openSheet({
    title: n.title,
    sub: [n.courseName, n.typeText, fmt(n.time)].filter(Boolean).join(' · '),
    body,
    footer: `${n.url ? `<button class="btn primary" data-act="open-url" data-url="${esc(n.url)}" data-title="${esc(n.title)}">查看平台活动 ↗</button>` : ''}
      <button class="btn" data-act="close-sheet">关闭</button>`,
  });
}

function openLoginSheet(reason = '') {
  openSheet({
    title: '登录统一身份认证',
    sub: reason || '请输入厦门大学统一身份认证学号与密码',
    body: `<div class="field"><label>学号</label><div class="control"><input class="input" id="mUser" value="${esc(Settings().username || '')}" placeholder="学号" /></div></div>
      <div class="field"><label>密码</label><div class="control"><input class="input" id="mPass" type="password" placeholder="密码" /></div></div>
      <div class="note">若平台触发图形验证码，请点击「手动登录窗口」完成一次认证，会话将自动持久化保持 30 天。</div>`,
    footer: `<button class="btn primary" data-act="sheet-login">保存并登录</button>
      <button class="btn" data-act="manual-login">手动登录窗口</button>
      <button class="btn ghost" data-act="close-sheet">取消</button>`,
  });
}

/* ---------------- 同步执行 ---------------- */
async function doSync(mode = 'auto') {
  if (S.busy) return;
  S.busy = true;
  setSyncUI('busy', mode === 'deep' ? '正在全量深度同步…' : '正在增量同步…');
  render();
  try {
    const r = await window.xmu.sync({ mode });
    if (r && r.ok) {
      const sec = r.cost ? ` (${(r.cost / 1000).toFixed(1)}s)` : '';
      setSyncUI('ok', `已同步 · ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`);
      toast(`同步完成${sec}：${r.stats?.courses || 0} 门课 · ${r.stats?.files || 0} 份资料`, 'ok');
    } else if (r && r.needsLogin) {
      setSyncUI('err', '需要登录');
      toast(r.message || '请先完成登录', 'err');
      openLoginSheet(r.message);
    } else {
      setSyncUI('err', '同步失败');
      toast((r && r.message) || '同步失败', 'err');
    }
  } catch (e) {
    setSyncUI('err', '同步异常');
    toast(String(e.message || e), 'err');
  } finally {
    S.busy = false;
    S.progressText = '';
    await refresh();
  }
}

function setSyncUI(kind, text) {
  const dot = $('#syncDot');
  if (dot) dot.className = `dot ${kind}`;
  const t = $('#syncText');
  if (t) t.textContent = text;
  const icon = $('#syncIcon');
  if (icon) icon.classList.toggle('spinning', kind === 'busy');
  const lbl = $('#btnSyncLabel');
  if (lbl) lbl.textContent = kind === 'busy' ? '同步中…' : '立即同步';
}

async function refresh() {
  if (!window.xmu) return;
  const st = await window.xmu.getState();
  S.state = st;
  applyTheme(currentThemeSetting(), false);
  const d = st.data || {};
  S.sig = [d.updatedAt, (d.courses || []).length, (d.todos || []).length, (d.files || []).length, (d.notices || []).length].join('|');
  updateChrome();
  render();
}

function updateChrome() {
  const s = Settings();
  const prof = D().profile || {};
  const hw = assignments();
  const pending = hw.filter((t) => hwState(t) === 'pending').length;
  const unread = notices().filter((n) => n.unread).length;

  const setB = (id, n) => {
    const el = $(id);
    if (!el) return;
    el.textContent = n;
    el.dataset.zero = n ? '0' : '1';
    el.style.display = n ? '' : 'none';
  };
  setB('#badgeAssignments', pending);
  setB('#badgeInbox', unread);
  setB('#badgeCourses', courses().length);
  setB('#badgeMaterials', files().length);

  const bUser = $('#brandUser');
  if (bUser) {
    bUser.textContent = prof.name ? `${prof.name} · ${s.username || ''}` : s.username ? s.username : '未登录';
  }

  if (!S.busy) {
    const d = D();
    if (!d.updatedAt) setSyncUI('', '尚未同步');
    else setSyncUI('ok', `更新于 ${fmtShort(d.updatedAt)}`);
  }
  updateDlDock();
}

/* ---------------- 全局事件委托 ---------------- */
async function handleAction(act, el, event) {
  const ds = el.dataset || {};

  switch (act) {
    case 'close-sheet':
      closeSheet();
      return;

    case 'sync':
      doSync('auto');
      return;
    case 'sync-deep':
      doSync('deep');
      return;

    case 'set-theme': {
      const val = ds.value || 'light';
      if (S.state && S.state.settings) S.state.settings.theme = val;
      applyTheme(val, true);
      await window.xmu.saveSettings({ theme: val });
      render();
      return;
    }

    case 'goto-settings':
      setPage('settings');
      return;
    case 'goto-assignments':
      S.hwFilter = ds.filter || 'pending';
      setPage('assignments', { keepFilter: true });
      return;
    case 'goto-materials':
      S.matStatus = ds.status || 'all';
      setPage('materials');
      return;
    case 'goto-courses':
      setPage('courses');
      return;
    case 'goto-inbox':
      setPage('inbox');
      return;

    case 'open-course':
      S.courseId = ds.id;
      S.page = 'courses';
      S.selectedFiles.clear();
      $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.page === 'courses'));
      render({ resetScroll: true });
      return;
    case 'back-courses':
      S.courseId = null;
      S.selectedFiles.clear();
      render({ resetScroll: true });
      return;

    case 'open-hw':
      openHomework(ds.id);
      return;
    case 'open-file':
      openFileModal(ds.id);
      return;
    case 'open-notice':
      openNotice(ds.id);
      return;

    /* ---------- 题图缩放 & 纸张衬底 & 内联 PDF ---------- */
    case 'zoom-img':
      openLightbox(el.getAttribute('src'), el.getAttribute('alt') || '作业题图');
      return;
    case 'zoom-src':
      openLightbox(ds.src, ds.title || '预览');
      return;
    case 'lb-close':
      closeLightbox();
      return;
    case 'lb-zoom-in':
      setLightboxZoom(S.lbZoom + 0.25);
      return;
    case 'lb-zoom-out':
      setLightboxZoom(S.lbZoom - 0.25);
      return;
    case 'lb-zoom-reset':
      setLightboxZoom(1);
      return;
    case 'toggle-paper-bg': {
      S.paperLightImg = !S.paperLightImg;
      $$('.rich-paper').forEach((p) => p.classList.toggle('paper-light-img', S.paperLightImg));
      el.textContent = S.paperLightImg ? '题图衬底：白纸' : '题图衬底：透明';
      return;
    }
    case 'inline-preview-attach':
      await loadInlineAttachmentPreview(ds.hw, Number(ds.idx) || 0, ds.kind || 'teacher');
      return;
    case 'close-inline-preview': {
      const slot = $('#hwInlinePreviewSlot');
      if (slot) slot.innerHTML = '';
      return;
    }
    case 'preview-local-file':
      await previewCoursewareLocal(ds.id);
      return;
    case 'preview-online':
      if (ds.url) window.xmu.openInApp(ds.url, ds.title || '在线预览');
      return;

    /* ---------- 多选与批量下载（支持 Shift 区间连选 + 原地无闪烁更新） ---------- */
    case 'toggle-select': {
      event.preventDefault();
      event.stopPropagation();
      const id = String(ds.id || '');
      if (!id) return;
      const shouldSelect = !S.selectedFiles.has(id);

      if (event.shiftKey && S.lastClickedFileId && S.lastClickedFileId !== id) {
        const visibleIds = $$('[data-act="toggle-select"]').map((node) => String(node.dataset.id || '')).filter(Boolean);
        const a = visibleIds.indexOf(S.lastClickedFileId);
        const b = visibleIds.indexOf(id);
        if (a !== -1 && b !== -1) {
          const [lo, hi] = a < b ? [a, b] : [b, a];
          for (let i = lo; i <= hi; i += 1) {
            if (shouldSelect) S.selectedFiles.add(visibleIds[i]);
            else S.selectedFiles.delete(visibleIds[i]);
          }
        }
      } else if (shouldSelect) {
        S.selectedFiles.add(id);
      } else {
        S.selectedFiles.delete(id);
      }
      S.lastClickedFileId = id;

      // 原地刷新勾选状态与悬浮批量栏，不重建列表 DOM
      $$('[data-act="toggle-select"]').forEach((wrap) => {
        const fid = String(wrap.dataset.id || '');
        const on = S.selectedFiles.has(fid);
        const inp = wrap.querySelector('.chk');
        if (inp) inp.checked = on;
        const row = wrap.closest('.row');
        if (row) row.classList.toggle('selected', on);
      });
      const slot = $('#batchStripSlot');
      if (slot) {
        const visIds = new Set($$('[data-act="row-file"]').map((r) => String(r.dataset.id || '')));
        slot.innerHTML = renderBatchStrip(files().filter((f) => visIds.has(String(f.id))));
      }
      return;
    }
    case 'select-group': {
      let ids = [];
      try { ids = JSON.parse(ds.ids || '[]').map(String); } catch {}
      const allIn = ids.length > 0 && ids.every((id) => S.selectedFiles.has(id));
      for (const id of ids) {
        if (allIn) S.selectedFiles.delete(id);
        else S.selectedFiles.add(id);
      }
      render();
      return;
    }
    case 'select-visible-all':
    case 'select-visible-new': {
      let ids = [];
      try { ids = JSON.parse(ds.ids || '[]').map(String); } catch {}
      S.selectedFiles.clear();
      for (const id of ids) S.selectedFiles.add(id);
      if (!ids.length) toast('当前列表没有未下载的可下载文件', 'ok');
      render();
      return;
    }
    case 'select-clear':
      S.selectedFiles.clear();
      render();
      return;

    case 'dl-selected': {
      const refs = [...S.selectedFiles].map((id) => ({ kind: 'file', id }));
      if (!refs.length) return;
      S.selectedFiles.clear();
      render();
      await startDownload(refs, { skipForbidden: true });
      return;
    }

    case 'dl-all-new': {
      const refs = files()
        .filter((f) => isFileDownloadable(f) && !isDownloadedFile(f))
        .map((f) => ({ kind: 'file', id: f.id }));
      if (!refs.length) return toast('全部可下载课件均已在本地', 'ok');
      await startDownload(refs, { skipForbidden: true });
      return;
    }

    case 'row-file': {
      const f = files().find((x) => String(x.id) === String(ds.id));
      if (!f) return;
      if (f.type === 'page' || !isFileDownloadable(f)) {
        if (f.url) window.xmu.openInApp(f.url, `${f.courseName} · ${f.title}`);
        else openFileModal(f.id);
        return;
      }
      const key = keyOfFile(f.id);
      const v = dlView(key);
      if (v.kind === 'running') return;
      if (v.kind === 'done') {
        const r = await window.xmu.openDownloaded(key);
        if (r && !r.ok) {
          toast('本地文件已移动，正在重新下载', 'err');
          delete S.dlDone[key];
          await startDownload([{ kind: 'file', id: f.id }], { skipForbidden: false });
        }
        return;
      }
      delete S.dl[key];
      await startDownload([{ kind: 'file', id: f.id }], { skipForbidden: false });
      return;
    }

    case 'dl-file': {
      const f = files().find((x) => String(x.id) === String(ds.id));
      if (!f) return;
      delete S.dl[keyOfFile(f.id)];
      await startDownload([{ kind: 'file', id: f.id }], { skipForbidden: false });
      return;
    }

    case 'dl-attach': {
      const key = keyOfAttach(ds.kind, ds.hw, ds.idx);
      delete S.dl[key];
      await startDownload([{ kind: ds.kind, id: ds.hw, idx: Number(ds.idx) || 0 }], { skipForbidden: false });
      return;
    }

    case 'dl-batch': {
      let refs = [];
      try { refs = JSON.parse(ds.refs || '[]'); } catch { return; }
      if (!refs.length) return toast('没有可下载的文件', 'err');
      await startDownload(refs, { skipForbidden: true });
      return;
    }

    case 'dl-cancel':
      await window.xmu.cancelDownload({ key: ds.key });
      delete S.dl[ds.key];
      refreshDlCell(ds.key);
      updateDlDock();
      return;

    case 'dl-cancel-batch':
      if (S.batch) await window.xmu.cancelDownload({ batchId: S.batch.batchId });
      return;

    case 'dl-retry-failed':
      await window.xmu.retryFailedDownloads();
      return;

    case 'dl-clear-failed':
      S.dlFailed = {};
      await window.xmu.clearFailedDownloads();
      updateDlDock();
      return;

    case 'dl-dock-toggle':
      S.dockExpanded = !S.dockExpanded;
      updateDlDock();
      return;

    case 'dl-dock-close':
      S.dockOpen = false;
      updateDlDock();
      return;

    case 'dl-open': {
      const r = await window.xmu.openDownloaded(ds.key);
      if (r && !r.ok) toast(r.message || '本地文件不存在', 'err');
      return;
    }
    case 'dl-reveal':
      await window.xmu.revealDownloaded(ds.key);
      return;
    case 'open-dl-dir':
      await window.xmu.openDownloadDir();
      return;
    case 'pick-dl-dir': {
      const r = await window.xmu.pickDownloadDir();
      if (r && r.ok) {
        toast(`下载目录已更新：${r.dir}`, 'ok');
        await refresh();
      }
      return;
    }

    /* ---------- 筛选与设置 ---------- */
    case 'hw-filter':
      S.hwFilter = ds.value;
      render({ resetScroll: true });
      return;
    case 'hw-group':
      S.hwGroup = ds.value;
      render({ resetScroll: true });
      return;
    case 'mat-status':
      S.matStatus = ds.value;
      render({ resetScroll: true });
      return;
    case 'mat-type':
      S.matType = ds.value;
      render({ resetScroll: true });
      return;

    case 'hw-export': {
      const r = await window.xmu.exportHomework();
      if (r && r.ok) toast(`已导出 ${r.count} 项作业至 ${r.dir}`, 'ok');
      else toast((r && r.message) || '导出失败', 'err');
      return;
    }

    case 'hw-dl-one': {
      toast('正在整理下载该项作业及匹配答案…');
      const r = await window.xmu.downloadHomeworkBundle([ds.id], { includeMine: true, includeAnswers: true, includeCourseAnswers: false });
      if (r && r.ok) {
        toast(r.message || '作业整理完成', 'ok');
        await refresh();
      } else {
        toast((r && r.message) || '作业整理失败', 'err');
      }
      return;
    }

    case 'hw-dl-batch': {
      let ids = [];
      try { ids = JSON.parse(ds.ids || '[]'); } catch { return; }
      if (!ids.length) return toast('没有可整理的作业', 'err');
      toast(`开始整理下载 ${ids.length} 项作业与参考答案…`);
      const r = await window.xmu.downloadHomeworkBundle(ids, { includeMine: true, includeAnswers: true, includeCourseAnswers: true });
      if (r && r.ok) {
        toast(r.message || '作业批量整理完成', 'ok');
        await refresh();
        if (r.dir) window.xmu.openPath(r.dir);
      } else {
        toast((r && r.message) || '批量整理失败', 'err');
      }
      return;
    }

    case 'hw-dl-answers': {
      let courseIds = [];
      try { courseIds = JSON.parse(ds.courses || '[]'); } catch {}
      toast('正在整理下载作业参考答案…');
      const r = await window.xmu.downloadHomeworkAnswers(courseIds);
      if (r && r.ok) {
        toast(r.message || '作业答案整理完成', 'ok');
        await refresh();
        if (r.dir) window.xmu.openPath(r.dir);
      } else {
        toast((r && r.message) || '没有可下载的作业答案', 'err');
      }
      return;
    }

    case 'open-path': {
      await window.xmu.openPath(ds.path || '');
      return;
    }

    case 'open-url':
      if (event) event.preventDefault();
      if (ds.url) window.xmu.openInApp(ds.url, ds.title || '数字化教学平台');
      return;

    case 'save-login': {
      const username = ($('#fUsername') || {}).value || '';
      const password = ($('#fPassword') || {}).value || '';
      if (!username.trim()) return toast('请填写学号', 'err');
      const patch = { username: username.trim(), autoLogin: !!($('#fAutoLogin') || {}).checked };
      if (password) patch.password = password;
      await window.xmu.saveSettings(patch);
      toast('账号已保存，开始同步…', 'ok');
      await doSync('auto');
      return;
    }

    case 'sheet-login': {
      const username = ($('#mUser') || {}).value || '';
      const password = ($('#mPass') || {}).value || '';
      if (!username.trim() || !password) return toast('请填写学号与密码', 'err');
      await window.xmu.saveSettings({ username: username.trim(), password });
      closeSheet();
      toast('已保存，正在登录并同步…', 'ok');
      await doSync('auto');
      return;
    }

    case 'manual-login': {
      closeSheet();
      toast('已打开认证窗口，登录完成后将自动同步', 'ok');
      const r = await window.xmu.manualLogin();
      if (r && r.ok) await doSync('auto');
      else toast((r && r.message) || '未完成登录', 'err');
      return;
    }

    case 'logout':
      await window.xmu.logout();
      toast('已退出登录', 'ok');
      await refresh();
      return;

    case 'save-sync':
      await window.xmu.saveSettings({
        autoSyncMinutes: Number(($('#fInterval') || {}).value || 0),
        syncOnStart: !!($('#fSyncOnStart') || {}).checked,
      });
      toast('同步策略已保存', 'ok');
      return;

    case 'save-ui':
      await window.xmu.saveSettings({
        closeToTray: !!($('#fTray') || {}).checked,
        openAtLogin: !!($('#fLogin') || {}).checked,
        compatMode: !!($('#fCompat') || {}).checked,
      });
      toast('窗口设置已保存', 'ok');
      return;

    case 'restart-mcp': {
      const port = Number(($('#fMcpPort') || {}).value || 39271);
      await window.xmu.saveSettings({ mcpEnabled: !!($('#fMcp') || {}).checked, mcpPort: port });
      const r = await window.xmu.restartMcp();
      toast(r && r.ok ? `MCP 服务已启动：${r.url || ''}` : (r && r.message) || '启动失败', r && r.ok ? 'ok' : 'err');
      await refresh();
      return;
    }

    case 'copy-mcp': {
      const cfg = await window.xmu.getMcpConfig();
      const url = (cfg && cfg.http && cfg.http.url) || 'http://127.0.0.1:39271/mcp';
      const text = JSON.stringify({ mcpServers: { 'xmu-course': { type: 'http', url } } }, null, 2);
      await navigator.clipboard.writeText(text).catch(() => {});
      toast('MCP 配置已复制到剪贴板', 'ok');
      return;
    }

    case 'open-folder':
      await window.xmu.openFolder();
      return;

    case 'clear-data':
      openSheet({
        title: '确认清空本地缓存？',
        sub: '仅重置本地缓存的课程/作业/课件索引，已下载到磁盘的文件和账号密码不会删除',
        body: '<div class="note">清空后点击一次「立即同步」即可重新拉取。</div>',
        footer: `<button class="btn danger" data-act="clear-data-confirm">确认清空</button>
          <button class="btn" data-act="close-sheet">取消</button>`,
      });
      return;

    case 'clear-data-confirm':
      await window.xmu.clearData();
      closeSheet();
      toast('本地缓存已清空', 'ok');
      await refresh();
      return;

    default:
      return;
  }
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (act === 'close-sheet') e.preventDefault();
  // 防止点击行内按钮时冒泡触发外层 row-file
  if (el.closest('.row') && act !== 'row-file' && act !== 'open-hw' && act !== 'open-notice') {
    e.stopPropagation();
  }
  handleAction(act, el, e).catch((err) => {
    console.error(err);
    toast(String(err.message || err), 'err');
  });
});

$('#nav').addEventListener('click', (e) => {
  const btn = e.target.closest('.nav-item');
  if (!btn || !btn.dataset.page) return;
  if (btn.dataset.page === 'courses') S.courseId = null;
  setPage(btn.dataset.page);
});

$('#overlay').addEventListener('click', (e) => {
  if (e.target === $('#overlay')) closeSheet();
});

$('#lightboxStage').addEventListener('click', (e) => {
  if (e.target === $('#lightboxStage')) closeLightbox();
});

$('#lightboxStage').addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    setLightboxZoom(S.lbZoom + (e.deltaY < 0 ? 0.15 : -0.15));
  },
  { passive: false }
);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('#lightbox').hidden) {
      e.preventDefault();
      closeLightbox();
      return;
    }
    if (sheetOpen) {
      e.preventDefault();
      closeSheet();
      return;
    }
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
    e.preventDefault();
    doSync('auto');
  }
});

let searchTimer = null;
$('#searchInput').addEventListener('input', (e) => {
  const v = e.target.value.trim();
  const clr = $('#btnSearchClear');
  if (clr) clr.hidden = !v;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    S.q = v;
    render({ resetScroll: true });
  }, 150);
});

$('#btnSearchClear').addEventListener('click', () => {
  const input = $('#searchInput');
  input.value = '';
  $('#btnSearchClear').hidden = true;
  S.q = '';
  render({ resetScroll: true });
});

document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.id === 'hwCourse') {
    S.hwCourse = el.value;
    render({ resetScroll: true });
  } else if (el.id === 'matCourse') {
    S.matCourse = el.value;
    S.selectedFiles.clear();
    render({ resetScroll: true });
  }
});

$('#btnSync').addEventListener('click', () => doSync('auto'));
$('#btnThemeToggle').addEventListener('click', toggleThemeQuick);
$('#btnOpenDlQueue').addEventListener('click', () => {
  S.dockOpen = !S.dockOpen;
  if (S.dockOpen) S.dockExpanded = true;
  updateDlDock();
});
$('#btnOpenPlatform').addEventListener('click', () => window.xmu.openInApp('https://lnt.xmu.edu.cn/user/index', '数字化教学平台'));

/* ---------------- 启动初始化 ---------------- */
async function boot() {
  applyTheme(localStorage.getItem('xmu_theme') || 'light', false);
  if (!window.xmu) {
    $('#content').innerHTML = emptyState('预加载桥未就绪', '请重启应用程序。');
    return;
  }

  window.xmu.onState((st) => {
    const d = st.data || {};
    const sig = [
      d.updatedAt,
      (d.courses || []).length,
      (d.todos || []).length,
      (d.files || []).length,
      (d.notices || []).length,
      st.settings.hasPassword,
      st.settings.theme,
      Object.keys(st.downloads || {}).length,
    ].join('|');
    S.state = st;
    applyTheme(currentThemeSetting(), false);
    if (sig === S.sig) {
      updateChrome();
      return;
    }
    S.sig = sig;
    updateChrome();
    render();
  });

  window.xmu.onProgress((p) => {
    S.progressText = p.message || '';
    const sub = $('#pageSub');
    if (sub && S.busy) sub.textContent = S.progressText;
    if (p.stage === 'done' || p.stage === 'error') S.progressText = '';
  });

  window.xmu.onDownload(onDlEvent);

  await refresh();
  applyTheme(currentThemeSetting(), true);
  setPage('home');
}

boot();
