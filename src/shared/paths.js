'use strict';
const path = require('path');
const fs = require('fs');

const APP_DIR_NAME = 'XMUCourseDesk';

/** 数据目录：%APPDATA%/XMUCourseDesk —— 主进程与独立 MCP 进程共用同一路径 */
function dataDir() {
  const base =
    process.env.XMU_DESK_DATA ||
    (process.env.APPDATA ? process.env.APPDATA : path.join(require('os').homedir(), '.config'));
  const dir = path.join(base, APP_DIR_NAME);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const files = {
  data: () => path.join(dataDir(), 'data.json'),
  settings: () => path.join(dataDir(), 'settings.json'),
  log: () => path.join(dataDir(), 'sync.log'),
  cookies: () => path.join(dataDir(), 'session.json'),
  downloads: () => path.join(dataDir(), 'downloads.json'),
};

module.exports = { dataDir, files, APP_DIR_NAME };
