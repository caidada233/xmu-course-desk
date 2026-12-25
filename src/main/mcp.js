'use strict';
const http = require('http');
const { toolDefs, handleTool } = require('../shared/mcp-tools');
const store = require('./store');
const auth = require('./auth');
const { files } = require('../shared/paths');

const PROTOCOL = '2024-11-05';
const APP_VERSION = (() => {
  try {
    return require('../../package.json').version;
  } catch {
    return '1.0.0';
  }
})();
let server = null;
let currentPort = 0;

function provider(syncFn) {
  return {
    getData: () => store.getData(),
    sync: syncFn,
    status: async () => {
      const st = store.getSettings();
      const fresh = !!(st.sessionOkAt && Date.now() - st.sessionOkAt < 12 * 3600 * 1000);
      return {
        loggedIn: fresh,
        username: st.username,
        dataPath: files.data(),
        mcpPort: currentPort,
      };
    },
  };
}

function isAllowedHost(hostHeader, port) {
  if (!hostHeader) return false;
  const h = String(hostHeader).trim().toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === '127.0.0.1' || h === 'localhost';
}

function isAllowedOrigin(origin, port) {
  if (!origin) return true;
  try {
    const url = new URL(origin);
    const localHost = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
    return url.protocol === 'http:' && localHost && Number(url.port || 80) === Number(port);
  } catch {
    return false;
  }
}

function json(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  const origin = res.xmuCorsOrigin;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
    'Access-Control-Allow-Headers': 'Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'MCP-Protocol-Version': PROTOCOL,
  });
  res.end(body);
}

function sseSend(res, obj) {
  res.write(`event: message\ndata: ${JSON.stringify(obj)}\n\n`);
}

async function handleRpc(msg, syncFn) {
  const defs = toolDefs(provider(syncFn));
  const { id, method, params } = msg || {};

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'xmu-course-desk', version: APP_VERSION },
        instructions:
          '厦门大学数字化教学平台助手。可查询课程、待办（作业/测试）、课件与公告；数据来自桌面端本地缓存，必要时调用 xmu_sync 刷新。',
      },
    };
  }
  if (method === 'notifications/initialized' || method === 'initialized') return null;
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: defs.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) },
    };
  }
  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    try {
      const out = await handleTool(defs, name, args);
      return { jsonrpc: '2.0', id, result: out };
    } catch (e) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: String(e.message || e) } };
    }
  }
  if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
  if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `未实现的方法: ${method}` } };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 8 * 1024 * 1024) reject(new Error('body too large'));
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

async function start(port, syncFn) {
  if (server) await stop();
  currentPort = port;
  server = http.createServer(async (req, res) => {
    if (!isAllowedHost(req.headers.host, port)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, message: 'Host not allowed' }));
    }
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin, port)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', Vary: 'Origin' });
      return res.end(JSON.stringify({ ok: false, message: 'Origin not allowed' }));
    }
    res.xmuCorsOrigin = origin;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
        'Access-Control-Allow-Headers': 'Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      });
      return res.end();
    }

    const url = new URL(req.url, `http://127.0.0.1:${port}`);

    if (url.pathname === '/health') {
      return json(res, {
        ok: true,
        name: 'xmu-course-desk',
        version: APP_VERSION,
        protocol: PROTOCOL,
        tools: toolDefs(provider(syncFn)).map((t) => t.name),
        updatedAt: store.getData().updatedAt,
      });
    }

    // 旧版 HTTP+SSE 传输
    if (url.pathname === '/sse' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
      });
      const sid = Math.random().toString(36).slice(2);
      res.write(`event: endpoint\ndata: /messages?sessionId=${sid}\n\n`);
      const timer = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => clearInterval(timer));
      return;
    }

    if (url.pathname === '/messages' && req.method === 'POST') {
      // 旧版传输的一次性请求，响应通过 /sse 推送；这里简化为一问一答
      const raw = await readBody(req);
      try {
        const msg = JSON.parse(raw);
        const out = await handleRpc(msg, syncFn);
        if (out) sseSend(res, out);
        res.end();
      } catch (e) {
        res.end();
      }
      return;
    }

    if ((url.pathname === '/mcp' || url.pathname === '/') && req.method === 'POST') {
      const raw = await readBody(req);
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        return json(res, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
      }
      if (Array.isArray(payload)) {
        const outs = [];
        for (const m of payload) {
          const r = await handleRpc(m, syncFn);
          if (r) outs.push(r);
        }
        return json(res, outs);
      }
      const out = await handleRpc(payload, syncFn);
      if (!out) {
        res.writeHead(202, origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {});
        return res.end();
      }
      return json(res, out);
    }

    if (url.pathname === '/mcp' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
      });
      res.write(': connected\n\n');
      const timer = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => clearInterval(timer));
      return;
    }

    json(res, { ok: false, message: 'Not found. MCP endpoint: POST /mcp' }, 404);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { port, url: `http://127.0.0.1:${port}/mcp` };
}

async function stop() {
  if (!server) return;
  await new Promise((r) => server.close(r));
  server = null;
}

function isRunning() {
  return !!server;
}

module.exports = { start, stop, isRunning, PROTOCOL };
