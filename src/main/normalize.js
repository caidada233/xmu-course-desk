'use strict';
const { toMs } = require('../shared/dates');

const BASE = 'https://course.xmu.edu.cn';

const F = {
  course: {
    id: ['course_id', 'cid', 'id', 'courseId', 'courseid', 'class_id', 'kcid'],
    name: ['course_name', 'courseName', 'name', 'title', 'kc_name', 'course'],
    code: ['course_code', 'courseCode', 'code', 'num', 'kc_code'],
    teacher: ['teacher', 'instructor', 'teacher_name', 'teacherName', 'create_teacher', 'instructors', 'teachers'],
    term: ['term', 'semester', 'semester_name', 'xnm', 'xqm', 'school_year', 'term_name'],
    semesterId: ['semester_id', 'semesterId', 'xqm_id'],
    cover: ['cover', 'img', 'image', 'cover_url', 'imgurl', 'logo'],
    count: ['student_count', 'student_num', 'studentCount', 'person_count'],
    status: ['course_status', 'status', 'state', 'status_text'],
    progress: ['study_completeness', 'progress', 'learn_progress', 'schedule', 'percent'],
    start: ['start_time', 'startTime', 'begin_time'],
    end: ['end_time', 'endTime'],
    url: ['url', 'link', 'href', 'course_url'],
    klass: ['class_name', 'classname', 'class', 'bj_name', 'teaching_class'],
  },
  todo: {
    id: ['id', 'work_id', 'homework_id', 'task_id', 'exam_id', 'activity_id', 'test_id', 'paper_id'],
    title: ['title', 'name', 'work_name', 'task_name', 'exam_name', 'activity_name', 'homework_name'],
    courseName: ['course_name', 'courseName', 'course', 'kc_name'],
    courseId: ['course_id', 'courseId', 'cid'],
    due: ['end_time', 'endTime', 'deadline', 'due_at', 'due_time', 'end_date', 'submit_end_time', 'expire_time', 'close_time'],
    start: ['start_time', 'startTime', 'begin_time', 'publish_time'],
    status: ['status', 'submit_status', 'state', 'status_text', 'work_status', 'is_submit', 'submit_state'],
    type: ['type', 'work_type', 'activity_type', 'category', 'type_name'],
    score: ['score', 'final_score', 'grade'],
    url: ['url', 'link', 'href'],
  },
  file: {
    id: ['id', 'file_id', 'resource_id', 'material_id', 'chapter_id', 'attachment_id'],
    title: ['file_name', 'filename', 'name', 'title', 'resource_name', 'material_name', 'original_name'],
    courseName: ['course_name', 'courseName', 'course', 'kc_name'],
    courseId: ['course_id', 'courseId', 'cid'],
    size: ['size', 'file_size', 'fileSize'],
    type: ['type', 'file_type', 'ext', 'file_ext', 'mime'],
    url: ['url', 'file_url', 'download_url', 'path', 'file_path', 'address'],
    chapter: ['chapter_name', 'chapter', 'section', 'catalog'],
    time: ['created_at', 'create_time', 'update_time', 'ctime'],
  },
  notice: {
    id: ['id', 'article_id', 'notice_id', 'message_id'],
    title: ['title', 'name', 'subject'],
    courseName: ['course_name', 'courseName', 'course', 'kc_name'],
    time: ['ctime', 'create_time', 'publish_time', 'created_at', 'send_time'],
    content: ['content', 'summary', 'desc', 'description'],
    url: ['url', 'link', 'href'],
  },
};

const IGNORE_KEYS = new Set(['config', 'setting', 'settings', 'lang', 'menu', 'option', 'select', 'dictionary']);

/**
 * 教师/助教等人员引用长得很像课程（都有 id、name），但课程一定有
 * course_code / url / cover / 学期等字段。只有人名字段的 {id,name}
 * 不能再被当成课程，否则课程列表会混进一堆老师。
 */
const PERSON_KEYS = new Set(['id', 'name', 'realname', 'nickname', 'avatar', 'username', 'email', 'phone', 'mobile']);
function isPersonRef(it) {
  if (!it || typeof it !== 'object' || Array.isArray(it)) return false;
  const keys = Object.keys(it).map((k) => k.toLowerCase());
  if (!keys.length) return false;
  if (!keys.some((k) => k === 'name' || k === 'realname' || k === 'nickname')) return false;
  return keys.every((k) => PERSON_KEYS.has(k));
}

/** 课程对象里的嵌套人员集合，不应再被扫描成独立的数据集 */
const PERSON_COLLECTION_PATH = /(^|\.)(instructors?|instructor_assistants|assistants?|teachers?|students?|members?|participants?|created_user|authors?)$/i;

function pick(obj, aliases) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const a of aliases) {
    if (obj[a] !== undefined && obj[a] !== null && obj[a] !== '') return obj[a];
  }
  const lower = {};
  for (const k of Object.keys(obj)) lower[k.toLowerCase()] = obj[k];
  for (const a of aliases) {
    const v = lower[a.toLowerCase()];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  for (const a of aliases) {
    const v = lower[a.toLowerCase()];
    if (v && typeof v === 'object') {
      const inner = pick(v, ['name', 'title', 'text', 'realname', 'nickname']);
      if (inner) return inner;
    }
  }
  return undefined;
}

// 只有 id + name 的对象（教师、学期、部门）不能当课程；真正的课程
// 至少还要带课程代码、链接、封面、教师、学期、进度之类的字段。
const COURSE_EVIDENCE = [
  F.course.code,
  F.course.teacher,
  F.course.term,
  F.course.cover,
  F.course.count,
  F.course.status,
  F.course.progress,
  F.course.start,
  F.course.end,
  F.course.url,
  F.course.klass,
  F.course.semesterId,
];
function hasCourseEvidence(it) {
  return COURSE_EVIDENCE.some((aliases) => pick(it, aliases) !== undefined);
}

/** 递归找出 JSON 中所有「对象数组」候选 */
function findArrays(node, out = [], path = '') {
  if (!node) return out;
  if (Array.isArray(node)) {
    if (node.length && node.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
      out.push({ path, arr: node });
    }
    node.forEach((x) => findArrays(x, out, path));
    return out;
  }
  if (typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (IGNORE_KEYS.has(k)) continue;
      findArrays(v, out, path ? `${path}.${k}` : k);
    }
  }
  return out;
}

function text(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) return v.map(text).filter(Boolean).join('、');
  if (typeof v === 'object') {
    const t = pick(v, ['name', 'title', 'realname', 'nickname', 'text', 'value']);
    return t === undefined ? '' : text(t);
  }
  return '';
}

const COURSE_HINT = /(course|mycourse|kc_list|class_list)/i;
const TODO_HINT = /(todo|task|homework|assignment|work_list|worklist|exam|test|quiz|activity|pending|schedule)/i;
const FILE_HINT = /(file|resource|material|chapter|ware|attachment|document|courseware)/i;
const NOTICE_HINT = /(notice|announce|article|message|bulletin)/i;

function shapeScore(item, kind) {
  const has = (aliases) => pick(item, aliases) !== undefined;
  if (kind === 'course') {
    let s = 0;
    if (has(F.course.name)) s += 2;
    if (has(F.course.teacher)) s += 2;
    if (has(F.course.count)) s += 1;
    if (has(F.course.term)) s += 1;
    if (has(F.course.start)) s += 1;
    return s;
  }
  if (kind === 'todo') {
    let s = 0;
    if (has(F.todo.title)) s += 2;
    if (has(F.todo.due)) s += 2;
    if (has(F.todo.status)) s += 1;
    if (has(F.todo.type)) s += 1;
    if (has(F.todo.courseName)) s += 1;
    return s;
  }
  if (kind === 'file') {
    let s = 0;
    if (has(F.file.title)) s += 2;
    if (has(F.file.size)) s += 1;
    if (has(F.file.url)) s += 1;
    if (has(F.file.type)) s += 1;
    return s;
  }
  if (kind === 'notice') {
    let s = 0;
    if (has(F.notice.title)) s += 2;
    if (has(F.notice.time)) s += 1;
    if (has(F.notice.content)) s += 1;
    return s;
  }
  return 0;
}

const THRESHOLD = { course: 4, todo: 4, file: 3, notice: 2 };

function detectKind(method, item, path) {
  const probe = `${method || ''} ${path || ''}`;
  const hints = [];
  if (COURSE_HINT.test(probe)) hints.push('course');
  if (TODO_HINT.test(probe)) hints.push('todo');
  if (FILE_HINT.test(probe)) hints.push('file');
  if (NOTICE_HINT.test(probe)) hints.push('notice');

  const scored = ['course', 'todo', 'file', 'notice']
    .map((k) => ({ k, s: shapeScore(item, k) + (hints.includes(k) ? 2 : 0) }))
    .sort((a, b) => b.s - a.s);

  const best = scored[0];
  if (!best || best.s < THRESHOLD[best.k]) return null;
  if (best.k === 'course' && (isPersonRef(item) || !hasCourseEvidence(item))) return null;
  // 文件类容错：没有接口提示时要求更强的字段证据，避免把课程卡误判成课件
  if (best.k === 'file' && !hints.includes('file') && shapeScore(item, 'file') < 4) return null;
  // 公告类同理：必须有时间字段
  if (best.k === 'notice' && !hints.includes('notice') && pick(item, F.notice.time) === undefined) return null;
  return best.k;
}

function sizeText(n) {
  const v = Number(n) || 0;
  if (!v) return '';
  if (v < 1024) return `${v} B`;
  if (v < 1048576) return `${Math.round(v / 1024)} KB`;
  return `${(v / 1048576).toFixed(1)} MB`;
}

const TYPE_MAP = {
  homework: '作业',
  assignment: '作业',
  exam: '考试',
  test: '测试',
  quiz: '测验',
  exercise: '练习',
  paper: '论文',
  discussion: '讨论',
  survey: '问卷',
  questionnaire: '问卷',
  material: '资料',
  video: '视频',
  live: '直播',
  attendance: '签到',
};

function mapType(t) {
  const s = text(t).trim();
  if (!s) return '作业';
  const hit = TYPE_MAP[s.toLowerCase()];
  return hit || s;
}

function statusDone(status) {
  const s = text(status).trim().toLowerCase();
  if (!s) return false;
  if (/^(0|false|no)$/.test(s)) return false;
  if (/(未提交|未交|待提交|待完成|未完成|进行中|待批阅|未开始|未参加|not.?submit|pending|todo|in.?progress)/i.test(s)) return false;
  return /(已提交|已交|已完成|已批阅|已评分|已结束|已通过|已完成|submitted|finished|done|complete|^1$|^2$|^3$)/i.test(s);
}

function absUrl(u) {
  if (!u) return '';
  const s = String(u);
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  if (s.startsWith('/')) return BASE + s;
  return `${BASE}/${s.replace(/^\.?\//, '')}`;
}

function mapCourse(it, priority = 0) {
  if (isPersonRef(it) || !hasCourseEvidence(it)) return null;
  const name = text(pick(it, F.course.name));
  if (!name) return null;
  const id = text(pick(it, F.course.id)) || name;
  return {
    id: String(id),
    name,
    code: text(pick(it, F.course.code)),
    teacher: text(pick(it, F.course.teacher)),
    term: text(pick(it, F.course.term)),
    cover: absUrl(text(pick(it, F.course.cover))),
    count: text(pick(it, F.course.count)),
    status: text(pick(it, F.course.status)),
    klass: text(pick(it, F.course.klass)),
    progress: Number(text(pick(it, F.course.progress)).replace('%', '')) || 0,
    semesterId: text(pick(it, F.course.semesterId)),
    priority: Number(priority) || 0,
    startAt: toMs(pick(it, F.course.start)),
    endAt: toMs(pick(it, F.course.end)),
    url: text(pick(it, F.course.url)) || (id ? `https://lnt.xmu.edu.cn/course/${id}#/` : ''),
    raw: it,
  };
}

function mapTodo(it) {
  const title = text(pick(it, F.todo.title));
  if (!title) return null;
  const dueAt = toMs(pick(it, F.todo.due));
  const status = text(pick(it, F.todo.status));
  const type = text(pick(it, F.todo.type));
  const courseName = text(pick(it, F.todo.courseName));
  const courseId = text(pick(it, F.todo.courseId));
  const id = `${courseId || courseName || 'x'}-${text(pick(it, F.todo.id)) || title}`;
  return {
    id,
    title,
    type: mapType(type),
    courseName,
    courseId,
    dueAt,
    startAt: toMs(pick(it, F.todo.start)),
    status,
    done: statusDone(status),
    score: text(pick(it, F.todo.score)),
    url: absUrl(text(pick(it, F.todo.url))),
    raw: it,
  };
}

function mapFile(it) {
  const title = text(pick(it, F.file.title));
  if (!title) return null;
  // 只收「课程资料」：必须能归属到某门课，或带下载链接
  // （平台「我的资源」是个人网盘，返回目录树和图片，混进来只会干扰）
  const link = text(pick(it, F.file.url));
  const courseName = text(pick(it, F.file.courseName));
  if (!courseName && !link) return null;
  const courseId = text(pick(it, F.file.courseId));
  return {
    id: `${courseId || courseName || 'x'}-${text(pick(it, F.file.id)) || title}`,
    title,
    courseName,
    courseId,
    size: text(pick(it, F.file.size)),
    type: text(pick(it, F.file.type)),
    chapter: text(pick(it, F.file.chapter)),
    url: absUrl(text(pick(it, F.file.url))),
    updatedAt: toMs(pick(it, F.file.time)),
    raw: it,
  };
}

function mapNotice(it) {
  const title = text(pick(it, F.notice.title));
  if (!title) return null;
  return {
    id: text(pick(it, F.notice.id)) || title,
    title,
    courseName: text(pick(it, F.notice.courseName)),
    time: toMs(pick(it, F.notice.time)),
    summary: text(pick(it, F.notice.content)).slice(0, 160),
    url: absUrl(text(pick(it, F.notice.url))),
    raw: it,
  };
}

const MAPPERS = { course: mapCourse, todo: mapTodo, file: mapFile, notice: mapNotice };

/** 登录态失效判定 */
function looksUnauthorized(json) {
  if (!json || typeof json !== 'object') return false;
  const msg = String(json.msg || json.message || '');
  if (json.data === 401 || json.code === 401 || json.status === 401) return true;
  return /(未登录|请登录|登录已过期|登录失效|token.*(失效|过期)|无权限|unauthorized)/i.test(msg);
}

/**
 * 从录制结果中抽取四类数据 + 可复用的接口配方
 */
function extract(records) {
  const datasets = { courses: [], todos: [], files: [], notices: [], unknown: [] };

  // 先定位当前学期（lnt: /api/my-semesters 里 is_active=true 的那条）
  const semesters = [];
  for (const rec of records) {
    for (const { arr, path } of findArrays(rec.json)) {
      if (!/semester/i.test(`${path} ${rec.url || ''}`)) continue;
      for (const it of arr) {
        if (it && it.is_active !== undefined) {
          semesters.push({ id: text(it.id), name: text(it.name), active: !!it.is_active });
        }
      }
    }
  }
  const activeSem = semesters.filter((x) => x.active);
  const recipes = [];
  let unauthorized = false;

  for (const rec of records) {
    const json = rec.json;
    if (!json) continue;
    // 课程活动响应只走后面的专项解析，避免被当成课程/待办数组误判
    if (Array.isArray(json.activities)) continue;
    if (looksUnauthorized(json)) unauthorized = true;
    // 提示来源：JSON-RPC 的 method，或 REST 的 URL（lnt 个人中心是 REST）
    const method = (rec.payload && rec.payload.method) || '';
    const hint = `${method} ${rec.url || ''}`;
    if (/menu\.getlist|menu\.homelayout|change_lang|verify|captcha|upload/i.test(method)) continue;
    if (/\/api\/user\/resources|\/api\/shared-resource\/classifications/i.test(rec.url || '')) continue;

    const arrays = findArrays(json).filter((a) => a.arr.length > 0 && a.arr.length < 5000);
    for (const { arr, path } of arrays) {
      if (PERSON_COLLECTION_PATH.test(path)) continue;
      const sample = arr[0];
      const kind = detectKind(hint, sample, path);
      if (!kind) continue;
      const body = (rec.payload && rec.payload.body) || rec.body || '';
      // 课程列表按可信度分级：带 semester_id 的是「当前学期全量」最准，
      // 其次是最近访问 / 最近开课，最后是历史全量
      let prio = 0;
      if (kind === 'course') {
        if (/"semester_id"\s*:\s*\[/.test(body)) prio = 3;
        else if (/recently_visited/i.test(body)) prio = 2;
        else if (/recently_started/i.test(body)) prio = 1;
      }
      const map = MAPPERS[kind];
      const mapped = arr.map((it) => (kind === 'course' ? mapCourse(it, prio) : map(it))).filter(Boolean);
      if (!mapped.length) continue;
      const bucket = kind === 'course' ? 'courses' : kind === 'todo' ? 'todos' : kind === 'file' ? 'files' : 'notices';
      datasets[bucket].push(...mapped);
      if (rec.url) {
        // 同一次响应里会扫出多个数组（课程、教师、附件…），配方按
        // 「方法 + URL + body」去重，否则同一个接口会被记录十几遍。
        const recipeBody = (rec.payload && rec.payload.body) || rec.body || '';
        const key = `${method || 'rest'}|${rec.url}|${recipeBody}`;
        const exists = recipes.some((r) => {
          const rMethod = (r.payload && r.payload.method) || 'rest';
          const rBody = (r.payload && r.payload.body) || r.body || '';
          return `${rMethod}|${r.url}|${rBody}` === key;
        });
        if (!exists) {
          recipes.push({
            url: rec.url,
            httpMethod: rec.httpMethod || 'GET',
            body: recipeBody,
            headers: rec.headers || {},
            payload: method ? { ...rec.payload } : null,
            kind: bucket,
            count: mapped.length,
            ts: Date.now(),
          });
        }
      }
    }
  }

  // 课程：优先用最可信来源（当前学期全量 > 最近访问/开课），平台全量列表含大量历史学期
  const topPrio = datasets.courses.reduce((m, c) => Math.max(m, c.priority || 0), 0);
  if (topPrio >= 3) datasets.courses = datasets.courses.filter((c) => c.priority === 3);
  else if (topPrio > 0) datasets.courses = datasets.courses.filter((c) => c.priority > 0);
  // 学期名只补在有 semesterId 的课程上，不伪造
  if (activeSem.length) {
    const activeSemById = new Map(activeSem.map((x) => [x.id, x.name]));
    for (const c of datasets.courses) {
      if (c.semesterId && activeSemById.has(c.semesterId) && !c.term) {
        c.term = activeSemById.get(c.semesterId);
      }
    }
  }

  /* ---- 课程学习活动：/api/courses/{id}/activities 同时含作业、测试、课件 ---- */
  const docNameById = new Map(datasets.courses.map((c) => [String(c.id), c.name]));
  const todoKeys = new Set(datasets.todos.map((t) => `${t.courseId || t.courseName}|${String(t.title || '').trim()}`));
  for (const rec of records) {
    const acts = rec.json && rec.json.activities;
    if (!Array.isArray(acts) || !acts.length) continue;
    const cid = String(text(pick(rec.json, ['course_id'])) || ((rec.url || '').match(/courses\/(\d+)\//) || [])[1] || '');
    const cname = docNameById.get(cid) || '';
    for (const a of acts) {
      if (!a || a.published === false) continue;
      const title = text(a.title);
      if (!title) continue;
      const t = text(a.type).toLowerCase();
      if (/^(homework|exam|quiz|test|exercise|assignment)$/.test(t)) {
        const key = `${cid}|${title.trim()}`;
        if (todoKeys.has(key)) continue;
        todoKeys.add(key);
        const aid = text(a.id);
        const desc = String(((a.data || {}).description) || '');
        const ups = Array.isArray(a.uploads) ? a.uploads.filter((u) => u && u.id) : [];
        datasets.todos.push({
          id: `${cid}-${aid}`,
          activityId: aid,
          title,
          type: mapType(t),
          courseName: cname,
          courseId: cid,
          dueAt: toMs(pick(a, ['end_time', 'deadline'])),
          startAt: toMs(a.start_time),
          updatedAt: toMs(a.updated_at),
          status: a.is_closed ? '已截止' : a.is_started ? '进行中' : '未开始',
          done: !!a.is_closed,
          score: text(a.score_percentage) && text(a.score_percentage) !== '0.00' ? text(a.score_percentage) : '',
          hasDesc: !!desc.replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, '').trim(),
          hasImages: /<img\b/i.test(desc),
          hasMath: /\$\$[\s\S]+?\$\$|\$[^$\n]+\$|\\\(|\\\[|\\frac|\\sum|\\int/.test(desc),
          attachCount: ups.length,
          url: `https://lnt.xmu.edu.cn/course/${cid}/learning-activity#/${aid}`,
          raw: a,
        });
      } else if (/^(material|page|document|file|video|audio|courseware)$/.test(t)) {
        const aid = text(a.id);
        const actUrl = `https://lnt.xmu.edu.cn/course/${cid}/learning-activity#/${aid}`;
        const ups = Array.isArray(a.uploads) ? a.uploads : [];
        for (const u of ups) {
          const name = text(u.name);
          if (!name) continue;
          const ext = (name.includes('.') ? name.split('.').pop() : text(u.type) || '').toLowerCase();
          const allowDownload = u.allow_download !== false;
          const canPreview = !!(
            u.allow_private_wps_office_view ||
            u.allow_aliyun_office_view ||
            /^(pdf|png|jpe?g|gif|webp|svg|txt|md)$/i.test(ext)
          );
          datasets.files.push({
            id: `${cid}-${aid}-${text(u.id)}`,
            activityId: aid,
            uploadId: text(u.id),
            title: name,
            courseName: cname,
            courseId: cid,
            size: sizeText(u.size),
            sizeBytes: Number(u.size) || 0,
            type: ext,
            allowDownload,
            canPreview,
            chapter: title,
            url: actUrl,
            updatedAt: toMs(u.created_at) || toMs(a.updated_at),
            raw: u,
          });
        }
        if (!ups.length) {
          datasets.files.push({
            id: `${cid}-${aid}-page`,
            activityId: aid,
            uploadId: '',
            title,
            courseName: cname,
            courseId: cid,
            size: '',
            sizeBytes: 0,
            type: 'page',
            allowDownload: false,
            canPreview: true,
            chapter: '课程页面',
            url: actUrl,
            updatedAt: toMs(a.updated_at),
            raw: a,
          });
        }
      }
    }
  }

  for (const k of ['courses', 'todos', 'files', 'notices']) {
    const seen = new Map();
    for (const item of datasets[k]) {
      const prev = seen.get(item.id);
      if (!prev) seen.set(item.id, item);
      else seen.set(item.id, { ...prev, ...item });
    }
    datasets[k] = [...seen.values()];
  }

  // 统一补课程名（活动接口只带 course_id）
  const nameById2 = new Map(datasets.courses.map((c) => [String(c.id), c.name]));
  for (const t of datasets.todos) if (!t.courseName) t.courseName = nameById2.get(String(t.courseId)) || '';
  for (const f of datasets.files) if (!f.courseName) f.courseName = nameById2.get(String(f.courseId)) || '';

  return { ...datasets, recipes, unauthorized };
}

module.exports = { extract, findArrays, detectKind, looksUnauthorized, pick, text, absUrl, mapTodo, isPersonRef };
