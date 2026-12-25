'use strict';
const fs = require('fs');
const path = require('path');
const { files } = require('../shared/paths');
const { isPersonRef } = require('./normalize');

const DEFAULTS = {
  settings: {
    username: '',
    passwordEnc: '',
    autoLogin: true,
    savePassword: true,
    autoSyncMinutes: 30,
    syncOnStart: true,
    mcpEnabled: true,
    mcpPort: 39271,
    openAtLogin: false,
    closeToTray: true,
    compatMode: false,
    theme: 'light',
    downloadDir: '',
    sessionOkAt: 0,
  },
  data: {
    updatedAt: null,
    profile: null,
    courses: [],
    todos: [],
    files: [],
    notices: [],
    recipes: [],
    syncLog: [],
  },
};

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return JSON.parse(JSON.stringify(fallback));
    const parsed = JSON.parse(raw);
    return merge(JSON.parse(JSON.stringify(fallback)), parsed);
  } catch {
    return JSON.parse(JSON.stringify(fallback));
  }
}

function merge(base, extra) {
  if (Array.isArray(base)) return Array.isArray(extra) ? extra : base;
  if (base && typeof base === 'object' && extra && typeof extra === 'object') {
    for (const k of Object.keys(extra)) {
      base[k] = k in base ? merge(base[k], extra[k]) : extra[k];
    }
    return base;
  }
  return extra === undefined ? base : extra;
}

function writeJson(file, obj) {
  const tmp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

let settings = null;
let data = null;
let saveTimer = null;

function loadSettings() {
  if (!settings) settings = readJson(files.settings(), DEFAULTS.settings);
  return settings;
}

/** 旧版本曾把教师列表当成课程写入缓存，启动时清理并从 raw 回填 v3 新增字段 */
function sanitizeData(d) {
  if (!d || typeof d !== 'object') return d;
  if (Array.isArray(d.courses)) {
    d.courses = d.courses.filter((c) => !isPersonRef(c && c.raw));
  }
  if (Array.isArray(d.recipes)) {
    d.recipes = d.recipes.filter(
      (r) => !/\/api\/user\/resources|\/api\/shared-resource\/classifications/i.test((r && r.url) || '')
    );
  }
  if (Array.isArray(d.todos)) {
    for (const t of d.todos) {
      if (!t || typeof t !== 'object') continue;
      const raw = t.raw || {};
      const aid = raw.id ? String(raw.id) : ((String(t.id || '').match(/^\d+-(\d+)$/) || [])[1] || '');
      if (aid && !t.activityId) t.activityId = aid;
      if (t.courseId && aid) {
        t.url = `https://lnt.xmu.edu.cn/course/${t.courseId}/learning-activity#/${aid}`;
      }
      const desc = String(((raw.data || {}).description) || '');
      t.hasDesc = !!desc.replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, '').trim();
      t.hasImages = /<img\b/i.test(desc);
      t.hasMath = /\$\$[\s\S]+?\$\$|\$[^$\n]+\$|\\\(|\\\[|\\frac|\\sum|\\int/.test(desc);
      t.attachCount = Array.isArray(raw.uploads) ? raw.uploads.filter((u) => u && u.id).length : (t.attachCount || 0);
    }
  }
  if (Array.isArray(d.files)) {
    for (const f of d.files) {
      if (!f || typeof f !== 'object') continue;
      const raw = f.raw || {};
      const parts = String(f.id || '').split('-');
      const aid = f.activityId || (parts.length >= 3 ? parts[1] : f.type === 'page' && raw.id ? String(raw.id) : '');
      if (aid) f.activityId = aid;
      if (raw.id && f.type !== 'page' && !f.uploadId) f.uploadId = String(raw.id);
      if (raw.size && !f.sizeBytes) f.sizeBytes = Number(raw.size) || 0;
      if (f.type === 'page') {
        f.allowDownload = false;
        f.canPreview = true;
      } else {
        f.allowDownload = raw.allow_download !== false;
        f.canPreview = !!(
          raw.allow_private_wps_office_view ||
          raw.allow_aliyun_office_view ||
          /^(pdf|png|jpe?g|gif|webp|svg|txt|md)$/i.test(f.type || '')
        );
      }
      if (f.courseId && aid) {
        f.url = `https://lnt.xmu.edu.cn/course/${f.courseId}/learning-activity#/${aid}`;
      } else if (f.courseId && !f.url) {
        f.url = `https://lnt.xmu.edu.cn/course/${f.courseId}#/`;
      }
    }
  }
  return d;
}

function loadData() {
  if (!data) {
    const raw = readJson(files.data(), DEFAULTS.data);
    const before = Array.isArray(raw.courses) ? raw.courses.length : 0;
    data = sanitizeData(raw);
    // 把清理结果写回磁盘，stdio 模式的 MCP 也就能读到干净的课程列表
    if (Array.isArray(data.courses) && before !== data.courses.length) {
      try {
        writeJson(files.data(), data);
      } catch {}
    }
  }
  return data;
}

function getSettings() {
  return loadSettings();
}

function setSettings(patch) {
  settings = Object.assign(loadSettings(), patch);
  writeJson(files.settings(), settings);
  return settings;
}

function getData() {
  return loadData();
}

function replaceData(next) {
  data = merge(JSON.parse(JSON.stringify(DEFAULTS.data)), next);
  writeJson(files.data(), data);
  return data;
}

function patchData(patch) {
  data = Object.assign(loadData(), patch);
  return saveDataSoon();
}

function saveDataSoon() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      writeJson(files.data(), loadData());
    } catch (e) {
      console.error('保存数据失败', e);
    }
  }, 200);
  return data;
}

function appendLog(entry) {
  const d = loadData();
  d.syncLog = [{ at: Date.now(), ...entry }, ...(d.syncLog || [])].slice(0, 60);
  saveDataSoon();
}

/** 供外部（MCP）读取的只读快照，永不含密码 */
function publicState() {
  const s = loadSettings();
  const d = loadData();
  const clean = (arr) => (arr || []).map(({ raw, ...rest }) => rest);
  let passwordUsable = false;
  if (s.passwordEnc) {
    try {
      passwordUsable = !!require('./crypto').decrypt(s.passwordEnc);
    } catch {
      passwordUsable = false;
    }
  }
  return {
    settings: {
      username: s.username,
      hasPassword: !!s.passwordEnc,
      passwordUsable,
      autoLogin: s.autoLogin,
      savePassword: s.savePassword,
      autoSyncMinutes: s.autoSyncMinutes,
      syncOnStart: s.syncOnStart,
      mcpEnabled: s.mcpEnabled,
      mcpPort: s.mcpPort,
      openAtLogin: s.openAtLogin,
      closeToTray: s.closeToTray,
      compatMode: s.compatMode,
      theme: s.theme || 'light',
    },
    data: {
      updatedAt: d.updatedAt,
      profile: d.profile,
      courses: clean(d.courses),
      todos: clean(d.todos),
      files: clean(d.files),
      notices: clean(d.notices),
      recipes: d.recipes || [],
      syncLog: d.syncLog || [],
    },
  };
}

module.exports = {
  DEFAULTS,
  getSettings,
  setSettings,
  getData,
  replaceData,
  patchData,
  saveDataSoon,
  appendLog,
  publicState,
};
