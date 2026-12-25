'use strict';
/** 作业导出：生成 CSV（Excel 可直接打开）+ JSON（完整明细） */
const fs = require('fs');
const path = require('path');

function stripHtml(h) {
  return String(h || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function stateOf(t) {
  const n = ((t.submission || {}).count) || 0;
  if (n > 0) return t.done ? '已提交（已截止）' : '已提交';
  return t.done ? '未提交（已截止）' : '待提交';
}

function fmt(ms) {
  return ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '';
}

function exportHomework(data, documentsDir) {
  const list = (data.todos || []).filter((t) => /作业|测试|考试|测验|练习/.test(t.type || ''));
  if (!list.length) return { ok: false, message: '还没有作业数据，先同步一次' };

  const stamp = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const dirName = `导出-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`;
  const outDir = path.join(documentsDir, '厦大课程助手', dirName);
  fs.mkdirSync(outDir, { recursive: true });

  const header = ['课程', '作业标题', '类型', '状态', '截止时间', '提交时间', '提交次数', '得分', '教师评语', '我的附件', '作业附件数', '链接'];
  const rows = list.map((t) => {
    const sub = t.submission || {};
    const l = sub.latest || {};
    return [
      t.courseName || '',
      t.title || '',
      t.type || '',
      stateOf(t),
      fmt(t.dueAt),
      fmt(l.submittedAt),
      String(sub.count || 0),
      l.score != null ? String(l.score) : '',
      l.comment || '',
      (l.files || []).map((f) => f.name).join(' / '),
      String(((t.raw || {}).uploads || []).length),
      t.url || '',
    ];
  });
  const csv = [header].concat(rows).map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const csvPath = path.join(outDir, '作业清单.csv');
  fs.writeFileSync(csvPath, '\ufeff' + csv, 'utf8');

  const detail = list.map((t) => ({
    courseName: t.courseName,
    title: t.title,
    type: t.type,
    state: stateOf(t),
    dueAt: t.dueAt ? new Date(t.dueAt).toISOString() : null,
    startAt: t.startAt ? new Date(t.startAt).toISOString() : null,
    url: t.url,
    description: stripHtml(((t.raw || {}).data || {}).description),
    teacherFiles: ((t.raw || {}).uploads || []).map((u) => ({ name: u.name, size: u.size, type: u.type })),
    mySubmission: t.submission || null,
  }));
  const jsonPath = path.join(outDir, '作业详情.json');
  fs.writeFileSync(jsonPath, JSON.stringify({ exportedAt: stamp.toISOString(), count: detail.length, list: detail }, null, 2), 'utf8');

  return { ok: true, dir: outDir, count: list.length, files: [csvPath, jsonPath] };
}

module.exports = { exportHomework, stripHtml };
