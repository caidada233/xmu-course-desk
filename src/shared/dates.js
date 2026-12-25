'use strict';

/** 尽可能把平台各种时间格式转成毫秒时间戳 */
function toMs(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') {
    if (v > 1e12) return v; // ms
    if (v > 1e9) return v * 1000; // s
    return null;
  }
  const s = String(v).trim();
  if (!s) return null;
  if (/^\d{10}$/.test(s)) return Number(s) * 1000;
  if (/^\d{13}$/.test(s)) return Number(s);
  // 带时区的 ISO（lnt 返回 2026-10-30T01:40:00Z）必须先交给 Date.parse，
  // 否则会被下面的本地时间解析逻辑当成北京时间，整体偏 8 小时
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const t = Date.parse(s);
    if (!Number.isNaN(t)) return t;
  }
  const norm = s.replace(/[年月]/g, '-').replace(/日/g, ' ').replace(/\//g, '-').trim();
  const m = norm.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
  if (m) {
    const [, y, mo, d, h = 0, mi = 0, sec = 0] = m;
    return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec)).getTime();
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function fmt(ms, withTime = true) {
  if (!ms) return '';
  const d = new Date(ms);
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return withTime ? `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}` : day;
}

function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 剩余时间的人话描述 */
function remainText(ms, now = Date.now()) {
  if (!ms) return '无截止';
  const diff = ms - now;
  const abs = Math.abs(diff);
  const day = 86400000;
  let txt;
  if (abs < 3600000) txt = `${Math.max(1, Math.round(abs / 60000))} 分钟`;
  else if (abs < day) txt = `${Math.round(abs / 3600000)} 小时`;
  else {
    let d = Math.floor(abs / day);
    let h = Math.round((abs - d * day) / 3600000);
    if (h === 24) {
      d += 1;
      h = 0;
    }
    txt = h ? `${d} 天 ${h} 小时` : `${d} 天`;
  }
  return diff >= 0 ? `剩 ${txt}` : `已逾期 ${txt}`;
}

/** 紧急度：overdue | today | soon | normal | none */
function urgency(ms, now = Date.now()) {
  if (!ms) return 'none';
  if (ms < now) return 'overdue';
  const diff = ms - now;
  if (dayKey(ms) === dayKey(now)) return 'today';
  if (diff < 3 * 86400000) return 'soon';
  return 'normal';
}

module.exports = { toMs, fmt, dayKey, remainText, urgency };
