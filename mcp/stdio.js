#!/usr/bin/env node
'use strict';
/**
 * 独立 MCP 服务（stdio 传输）
 * - 桌面端正在运行时：转发到 http://127.0.0.1:<port>/mcp，可触发实时同步
 * - 桌面端未运行：直接读取本地缓存 data.json，只读可用
 */
const fs = require('fs');
const http = require('http');
const path = require('path');

const { toolDefs, handleTool } = require('../src/shared/mcp-tools');
const { files } = require('../src/shared/paths');

let cachedPort = null;

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(files.settings(), 'utf8'));
  } catch {
    return {};
  }
}

function readData() {
  try {
    return JSON.parse(fs.readFileSync(files.data(), 'utf8'));
  } catch {
    return { courses: [], todos: [], files: [], notices: [], recipes: [], updatedAt: null, syncLog: [] };
  }
}

function probe(port, timeout = 400) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(b).ok === true);
        } catch {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

function forward(port, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        timeout: 120000,
      },
      (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => {
          try {
            resolve(b ? JSON.parse(b) : null);
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('timeout'));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

const provider = {
  getData: () => readData(),
  status: async () => ({
    loggedIn: false,
    username: readSettings().username || '',
    dataPath: files.data(),
    mcpPort: cachedPort,
    mode: 'stdio',
  }),
};

const defs = toolDefs(provider);

async function localHandle(msg) {
  const { id, method, params } = msg || {};
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'xmu-course-desk-stdio', version: '1.0.0' },
        instructions:
          '厦门大学数字化教学平台助手（stdio 独立模式）。数据来自桌面端本地缓存；如需最新数据请先打开桌面端同步。',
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
    try {
      const out = await handleTool(defs, name, (params && params.arguments) || {});
      return { jsonrpc: '2.0', id, result: out };
    } catch (e) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: String(e.message || e) } };
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `未实现的方法: ${method}` } };
}

function send(obj) {
  if (!obj) return;
  process.stdout.write(JSON.stringify(obj) + '\n');
}

let buf = '';

process.stdin.setEncoding('utf8');
process.stdin.on('data', async (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    const batch = Array.isArray(msg);
    const list = batch ? msg : [msg];
    const outs = [];
    for (const m of list) {
      let out = null;
      try {
        const port = Number(readSettings().mcpPort) || 39271;
        if (cachedPort === null || cachedPort !== port) cachedPort = port;
        const alive = await probe(cachedPort);
        out = alive ? await forward(cachedPort, m).catch(() => null) : null;
        if (!out) out = await localHandle(m);
      } catch (e) {
        out = { jsonrpc: '2.0', id: (m && m.id) || null, error: { code: -32603, message: String(e.message || e) } };
      }
      if (out) outs.push(out);
    }
    if (outs.length) send(batch ? outs : outs[0]);
  }
});

process.stdin.on('end', () => process.exit(0));
process.on('uncaughtException', (e) => {
  process.stderr.write(`[xmu-mcp] ${e.stack || e}\n`);
});
