'use strict';
const { fmt, remainText, urgency, toMs } = require('./dates');

function mdTable(rows, headers) {
  if (!rows.length) return '（暂无数据）';
  const head = `| ${headers.join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  return [head, sep, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
}

function trim(s, n = 60) {
  const t = String(s || '').replace(/\|/g, '／').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function filterTodos(todos, filter) {
  const now = Date.now();
  const active = todos.filter((t) => !t.done);
  switch (filter) {
    case 'overdue':
      return active.filter((t) => t.dueAt && t.dueAt < now);
    case 'today':
      return active.filter((t) => t.dueAt && urgency(t.dueAt, now) === 'today');
    case 'week':
      return active.filter((t) => t.dueAt && t.dueAt - now <= 7 * 86400000 && t.dueAt >= now);
    case 'pending':
      return active;
    case 'unsubmitted':
      return active.filter((t) => !(((t.submission || {}).count) > 0));
    case 'submitted':
      return todos.filter((t) => ((t.submission || {}).count) > 0);
    default:
      return todos;
  }
}

function courseMatch(item, course) {
  if (!course) return true;
  const q = String(course).toLowerCase();
  return (
    String(item.courseName || '').toLowerCase().includes(q) ||
    String(item.courseId || '').toLowerCase() === q
  );
}

function toolDefs(provider) {
  const getData = () => provider.getData() || {};

  return [
    {
      name: 'xmu_overview',
      description:
        '获取厦门大学数字化教学平台的总体概览：待办数量、最近截止的作业/测试、课程清单与同步状态。适合作为回答“我有什么要做的”的第一步。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => {
        const d = getData();
        const todos = (d.todos || []).filter((t) => !t.done).sort((a, b) => (a.dueAt || 1e15) - (b.dueAt || 1e15));
        const top = todos.slice(0, 8);
        const lines = [
          `# 厦大课程概览`,
          `数据更新时间：${d.updatedAt ? fmt(d.updatedAt) : '尚未同步'}`,
          `课程 ${(d.courses || []).length} 门 ｜ 未完成待办 ${todos.length} 项 ｜ 课件 ${(d.files || []).length} 个`,
          '',
          '## 最近的待办',
          mdTable(
            top.map((t) => [trim(t.title, 40), trim(t.courseName, 18), t.dueAt ? fmt(t.dueAt) : '—', remainText(t.dueAt)]),
            ['任务', '课程', '截止时间', '剩余']
          ),
          '',
          '## 课程列表',
          mdTable(
            (d.courses || []).map((c) => [trim(c.name, 28), trim(c.teacher, 12), trim(c.term, 14)]),
            ['课程', '教师', '学期']
          ),
        ];
        return lines.join('\n');
      },
    },
    {
      name: 'xmu_todos',
      description:
        '查询作业/测试清单（含历史已截止），返回截止时间、剩余时间、我的提交次数与得分。支持 unsubmitted（还没交）与 submitted（已交）筛选。',
      inputSchema: {
        type: 'object',
        properties: {
          filter: {
            type: 'string',
            enum: ['pending', 'overdue', 'today', 'week', 'unsubmitted', 'submitted', 'all'],
            description: '默认 pending（未完成）；unsubmitted=还没交的，submitted=已交过的，all=含历史已截止',
          },
          course: { type: 'string', description: '按课程名或课程 id 过滤（可选，模糊匹配）' },
          limit: { type: 'number', description: '最多返回条数，默认 30' },
        },
        additionalProperties: false,
      },
      handler: async ({ filter = 'pending', course = '', limit = 30 } = {}) => {
        const d = getData();
        let list = filterTodos(d.todos || [], filter).filter((t) => courseMatch(t, course));
        list.sort((a, b) => (a.dueAt || 1e15) - (b.dueAt || 1e15));
        list = list.slice(0, limit);
        if (!list.length) return '没有符合条件的待办事项。';
        const subState = (t) => {
          const sub = t.submission || {};
          const n = sub.count || 0;
          if (n > 0) return t.done ? `已交${n}次·已截止` : `已交${n}次`;
          return t.done ? '未交·已截止' : '待提交';
        };
        const scoreOf = (t) => {
          const l = (t.submission || {}).latest || {};
          return l.score != null ? String(l.score) : '';
        };
        const table = mdTable(
          list.map((t) => [
            trim(t.title, 44),
            trim(t.courseName, 16),
            t.type || '作业',
            t.dueAt ? fmt(t.dueAt) : '—',
            remainText(t.dueAt),
            subState(t),
            scoreOf(t),
          ]),
          ['任务', '课程', '类型', '截止', '剩余', '提交', '得分']
        );
        const links = list
          .filter((t) => t.url)
          .slice(0, 10)
          .map((t) => `- ${trim(t.title, 40)}: ${t.url}`)
          .join('\n');
        return [`共 ${list.length} 项：`, table, links ? `\n链接：\n${links}` : ''].join('\n');
      },
    },
    {
      name: 'xmu_courses',
      description: '查询已选课程列表，包含课程名、教师、学期、班级与学习进度。',
      inputSchema: {
        type: 'object',
        properties: { keyword: { type: 'string', description: '按课程名/教师模糊过滤（可选）' } },
        additionalProperties: false,
      },
      handler: async ({ keyword = '' } = {}) => {
        const d = getData();
        const q = keyword.toLowerCase();
        const list = (d.courses || []).filter(
          (c) => !q || `${c.name} ${c.teacher} ${c.code}`.toLowerCase().includes(q)
        );
        if (!list.length) return '没有匹配的课程。';
        return [
          `共 ${list.length} 门课程：`,
          mdTable(
            list.map((c) => [trim(c.name, 32), trim(c.teacher, 14), trim(c.term, 16), c.progress ? `${c.progress}%` : '—']),
            ['课程', '教师', '学期', '进度']
          ),
        ].join('\n');
      },
    },
    {
      name: 'xmu_courseware',
      description: '查询课件/课程资源列表（章节文件、PPT、文档等），可按课程或关键词过滤。',
      inputSchema: {
        type: 'object',
        properties: {
          course: { type: 'string', description: '课程名或 id（可选）' },
          keyword: { type: 'string', description: '文件名关键词（可选）' },
          limit: { type: 'number', description: '默认 40' },
        },
        additionalProperties: false,
      },
      handler: async ({ course = '', keyword = '', limit = 40 } = {}) => {
        const d = getData();
        const q = keyword.toLowerCase();
        const list = (d.files || [])
          .filter((f) => courseMatch(f, course))
          .filter((f) => !q || String(f.title).toLowerCase().includes(q))
          .slice(0, limit);
        if (!list.length) return '没有匹配的课件。可尝试先执行 xmu_sync 同步最新数据。';
        return [
          `共 ${list.length} 个资源：`,
          mdTable(
            list.map((f) => [trim(f.title, 46), trim(f.courseName, 16), trim(f.chapter, 16), f.type || '—']),
            ['文件', '课程', '章节', '类型']
          ),
          '\n可下载/打开链接：\n' + list.filter((f) => f.url).slice(0, 15).map((f) => `- ${trim(f.title, 40)}: ${f.url}`).join('\n'),
        ].join('\n');
      },
    },
    {
      name: 'xmu_notices',
      description: '查询课程公告/通知。',
      inputSchema: {
        type: 'object',
        properties: { limit: { type: 'number', description: '默认 20' } },
        additionalProperties: false,
      },
      handler: async ({ limit = 20 } = {}) => {
        const d = getData();
        const list = (d.notices || []).slice(0, limit);
        if (!list.length) return '暂无公告数据。';
        return mdTable(
          list.map((n) => [trim(n.title, 46), trim(n.courseName, 16), n.time ? fmt(n.time, false) : '—']),
          ['标题', '课程', '时间']
        );
      },
    },
    {
      name: 'xmu_sync',
      description: '立即从厦门大学数字化教学平台同步最新课程/待办/课件数据（需要桌面端已登录），完成后返回统计结果。',
      inputSchema: {
        type: 'object',
        properties: { mode: { type: 'string', enum: ['auto', 'deep'], description: 'auto 快速；deep 会读取页面并学习新接口' } },
        additionalProperties: false,
      },
      handler: async ({ mode = 'auto' } = {}) => {
        if (!provider.sync) return '当前运行模式不支持主动同步，请先打开桌面端并登录。';
        const r = await provider.sync({ mode });
        if (!r.ok) return `同步失败：${r.message || r.reason || '未知原因'}${r.needsLearning ? '（建议在桌面端使用「学习模式」浏览一次平台）' : ''}`;
        return `同步完成：课程 ${r.stats.courses} 门，未完成待办 ${r.stats.todos} 项，课件 ${r.stats.files} 个，用时 ${Math.round((r.cost || 0) / 100) / 10}s。`;
      },
    },
    {
      name: 'xmu_status',
      description: '查看桌面端登录状态、上次同步时间与数据规模，用于排查数据为空的原因。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => {
        const d = getData();
        const st = provider.status ? await provider.status() : {};
        const lines = [
          `登录状态：${st.loggedIn ? '已登录' : '未登录 / 会话可能已过期'}`,
          `账号：${st.username || '未配置'}`,
          `上次同步：${d.updatedAt ? fmt(d.updatedAt) : '从未同步'}`,
          `数据量：课程 ${(d.courses || []).length}，待办 ${(d.todos || []).length}，课件 ${(d.files || []).length}，公告 ${(d.notices || []).length}`,
          `已学习接口：${(d.recipes || []).length} 个`,
          `数据文件：${st.dataPath || '—'}`,
        ];
        if (d.syncLog && d.syncLog.length) {
          lines.push('', '最近日志：', ...d.syncLog.slice(0, 5).map((l) => `- ${fmt(l.at)} ${l.ok ? '✓' : '✗'} ${l.message}`));
        }
        return lines.join('\n');
      },
    },
  ];
}

async function handleTool(defs, name, args) {
  const def = defs.find((d) => d.name === name);
  if (!def) throw new Error(`未知工具: ${name}`);
  const text = await def.handler(args || {});
  return { content: [{ type: 'text', text: String(text) }] };
}

module.exports = { toolDefs, handleTool };
