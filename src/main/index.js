'use strict';
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, shell, Tray, Menu, nativeImage, dialog, protocol, nativeTheme } = require('electron');

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'xmu-media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      bypassCSP: false,
    },
  },
]);

const { dataDir, files } = require('../shared/paths');
app.setPath('userData', dataDir());

// 兜底：任何未捕获的主进程异常只记日志，不再弹出崩溃对话框打断用户
process.on('uncaughtException', (err) => {
  console.error('[main] uncaughtException:', err && err.stack ? err.stack : err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[main] unhandledRejection:', reason);
});

const store = require('./store');
const auth = require('./auth');
const syncService = require('./sync');
const downloader = require('./downloader');
const mcp = require('./mcp');
const cryptoBox = require('./crypto');
const { BASE } = auth;

let mainWindow = null;
let tray = null;
let browserWindows = new Set();
let syncTimer = null;
let quitting = false;

/**
 * GPU 策略：默认保留硬件加速（关掉会让整个窗口走软件渲染，滚动/拖窗明显发卡）。
 * 只有「用户手动开启兼容模式」或「上次运行 GPU 进程崩溃过」时才禁用。
 */
const GPU_FLAG = path.join(dataDir(), 'gpu-crash.flag');
let gpuCrashes = 0;
try {
  const compat = !!store.getSettings().compatMode || fs.existsSync(GPU_FLAG);
  if (compat) app.disableHardwareAcceleration();
} catch {}
let relaunching = false;
app.on('child-process-gone', (_e, details) => {
  try {
    if (!details || details.type !== 'GPU') return;
    if (details.reason === 'clean-exit' || details.reason === 'killed') return;
    gpuCrashes += 1;
    if (relaunching || fs.existsSync(GPU_FLAG)) return;
    // 显卡进程异常：记标记并自动以兼容模式重启一次，避免用户看到"闪退"
    fs.writeFileSync(GPU_FLAG, new Date().toISOString());
    relaunching = true;
    if (app.isReady()) {
      const args = process.argv.slice(1).filter((a) => a !== '--disable-gpu' && a !== '--disable-software-rasterizer');
      app.relaunch({ args: [...args, '--disable-gpu'] });
      app.exit(0);
    }
  } catch {}
});

const isDev = process.argv.includes('--dev');

function iconPath() {
  const candidates = [
    path.join(app.getAppPath(), 'build/icon.ico'),
    path.join(__dirname, '../../build/icon.ico'),
    path.join(process.resourcesPath || '', 'app/build/icon.ico'),
  ];
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch {}
  }
  return undefined;
}

function resolveIsDark(themeSetting) {
  const t = themeSetting || store.getSettings().theme || 'light';
  if (t === 'dark') return true;
  if (t === 'light') return false;
  return !!nativeTheme.shouldUseDarkColors;
}

function overlayColors(isDark) {
  return isDark
    ? { color: '#111318', symbolColor: '#94a3b8', height: 42 }
    : { color: '#f7f8fa', symbolColor: '#475569', height: 42 };
}

function applyWindowTheme(isDark) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.setTitleBarOverlay(overlayColors(isDark));
    mainWindow.setBackgroundColor(isDark ? '#111318' : '#f7f8fa');
  } catch {}
}

function createWindow() {
  const isDark = resolveIsDark();
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 1020,
    minHeight: 660,
    show: false,
    backgroundColor: isDark ? '#111318' : '#f7f8fa',
    title: '厦大课程助手',
    icon: iconPath(),
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: overlayColors(isDark),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());
  if (isDev) mainWindow.webContents.openDevTools({ mode: 'detach' });
  mainWindow.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) console.error('[renderer]', message);
  });
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[load-fail]', code, desc, url);
  });

  mainWindow.on('close', (e) => {
    if (!quitting && store.getSettings().closeToTray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function broadcast(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function statePayload() {
  const s = store.publicState();
  return {
    ...s,
    downloads: downloader.manifest(),
    runtime: {
      mcpRunning: mcp.isRunning(),
      mcpUrl: mcp.isRunning() ? `http://127.0.0.1:${s.settings.mcpPort}/mcp` : '',
      dataPath: files.data(),
      downloadDir: downloader.rootDir(),
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      gpuCompat: (() => {
        try {
          return fs.existsSync(GPU_FLAG) || !!s.settings.compatMode;
        } catch {
          return false;
        }
      })(),
    },
  };
}

function pushState() {
  broadcast('state:updated', statePayload());
}

function setupIpc() {
  ipcMain.handle('state:get', async () => statePayload());

  ipcMain.handle('settings:save', async (_e, patch) => {
    const clean = {};
    const allow = [
      'username',
      'autoLogin',
      'savePassword',
      'autoSyncMinutes',
      'syncOnStart',
      'mcpEnabled',
      'mcpPort',
      'openAtLogin',
      'closeToTray',
      'compatMode',
      'theme',
      'downloadDir',
    ];
    for (const k of allow) if (patch[k] !== undefined) clean[k] = patch[k];

    if (patch.password !== undefined) {
      const pwd = String(patch.password || '');
      // 用自建 AES-GCM，避免 safeStorage 与程序路径绑定导致升级后密码解不开
      clean.passwordEnc = pwd ? cryptoBox.encrypt(pwd) : '';
    }

    const prev = store.getSettings();
    store.setSettings(clean);

    if (clean.mcpPort !== undefined && clean.mcpPort !== prev.mcpPort && mcp.isRunning()) {
      await restartMcp();
    }
    if (clean.mcpEnabled !== undefined) {
      if (clean.mcpEnabled && !mcp.isRunning()) await restartMcp();
      if (!clean.mcpEnabled && mcp.isRunning()) await mcp.stop();
    }
    // 取消兼容模式时清掉自动降级标记，让用户能真正恢复硬件加速
    if (clean.compatMode === false) {
      try {
        if (fs.existsSync(GPU_FLAG)) fs.unlinkSync(GPU_FLAG);
      } catch {}
    }
    if (clean.openAtLogin !== undefined) {
      try {
        app.setLoginItemSettings({ openAtLogin: !!clean.openAtLogin, path: process.execPath });
      } catch {}
    }
    if (clean.theme !== undefined) {
      applyWindowTheme(resolveIsDark(clean.theme));
    }
    pushState();
    return { ok: true };
  });

  ipcMain.handle('theme:overlay', async (_e, isDark) => {
    applyWindowTheme(!!isDark);
    return { ok: true };
  });

  ipcMain.handle('auth:login', async () => {
    const r = await syncService.ensureLogin({ force: true });
    pushState();
    return r;
  });

  ipcMain.handle('auth:manual', async () => {
    const r = await auth.manualLogin();
    pushState();
    return r;
  });

  ipcMain.handle('auth:logout', async () => {
    await auth.logout();
    store.setSettings({ landingUrl: '' });
    pushState();
    return { ok: true };
  });

  // 导出作业清单到本地（CSV + JSON）
  ipcMain.handle('homework:export', async () => {
    try {
      const r = require('./exporter').exportHomework(store.getData(), app.getPath('documents'));
      if (r.ok) store.appendLog({ ok: true, message: `导出 ${r.count} 项作业 → ${r.dir}` });
      return r;
    } catch (e) {
      return { ok: false, message: String(e.message || e) };
    }
  });

  /* ---------- 下载与预览 ---------- */
  ipcMain.handle('file:download', async (_e, refs, opts) => {
    try {
      return await downloader.enqueue(refs, opts || {});
    } catch (e) {
      return { ok: false, message: String(e.message || e) };
    }
  });

  ipcMain.handle('file:retryFailed', async () => {
    try {
      return await downloader.retryFailed();
    } catch (e) {
      return { ok: false, message: String(e.message || e) };
    }
  });
  ipcMain.handle('file:clearFailed', async () => downloader.clearFailed());
  ipcMain.handle('file:queue', async () => downloader.getQueueState());
  ipcMain.handle('file:preview', async (_e, ref) => {
    try {
      return await downloader.ensureLocalForPreview(ref);
    } catch (e) {
      return { ok: false, message: String(e.message || e) };
    }
  });

  ipcMain.handle('file:cancel', async (_e, opts) => downloader.cancel(opts || {}));
  ipcMain.handle('file:open', async (_e, key) => downloader.openFile(key));
  ipcMain.handle('file:reveal', async (_e, key) => downloader.reveal(key));
  ipcMain.handle('file:openDir', async () => downloader.openDir());

  ipcMain.handle('file:pickDir', async () => {
    const r = await dialog.showOpenDialog(mainWindow || undefined, {
      title: '选择下载目录',
      defaultPath: downloader.rootDir(),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    const dir = r.filePaths[0];
    store.setSettings({ downloadDir: dir });
    pushState();
    return { ok: true, dir };
  });

  // 作业题干与附件：支持按需补抓详情 + 富文本安全清洗
  ipcMain.handle('homework:detail', async (_e, id) => {
    try {
      return (await downloader.homeworkDetail(id)) || { ok: false, message: '作业不存在，请重新同步' };
    } catch (e) {
      return { ok: false, message: String(e.message || e) };
    }
  });

  // 一键整理下载单条/批量作业全套（原题HTML+题图+附件+答案+我的提交）
  ipcMain.handle('homework:downloadBundle', async (_e, todoIds, opts) => {
    try {
      const r = await downloader.downloadHomeworkBundle(todoIds, opts || {});
      pushState();
      return r;
    } catch (e) {
      return { ok: false, message: String(e.message || e) };
    }
  });

  // 仅一键整理下载作业参考答案
  ipcMain.handle('homework:downloadAnswers', async (_e, courseIds) => {
    try {
      const r = await downloader.downloadHomeworkAnswers(courseIds || []);
      pushState();
      return r;
    } catch (e) {
      return { ok: false, message: String(e.message || e) };
    }
  });

  ipcMain.handle('file:openPath', async (_e, targetPath) => downloader.openPathDirect(targetPath));

  ipcMain.handle('sync:now', async (_e, opts) => {
    resetSyncBackoff();
    const r = await syncService.sync(opts || { mode: 'auto' });
    if (!r || !r.ok) {
      failStreak = 1;
      lastFailReason = (r && (r.reason || r.stage)) || 'unknown';
    }
    pushState();
    return r;
  });

  ipcMain.handle('sync:learn', async () => {
    const r = await syncService.learn();
    pushState();
    return r;
  });

  ipcMain.handle('open:external', async (_e, url) => {
    if (!url) return { ok: false };
    if (/^https?:\/\/([a-z0-9-]+\.)*xmu\.edu\.cn/i.test(url)) return openInApp(url);
    await shell.openExternal(url);
    return { ok: true };
  });

  ipcMain.handle('open:inapp', async (_e, url, title) => openInApp(url, title));

  ipcMain.handle('mcp:restart', async () => restartMcp());
  ipcMain.handle('mcp:config', async () => mcpConfig());

  ipcMain.handle('data:clear', async () => {
    store.replaceData({ ...store.DEFAULTS.data });
    pushState();
    return { ok: true };
  });

  ipcMain.handle('data:openFolder', async () => {
    shell.showItemInFolder(files.data());
    return { ok: true };
  });

  ipcMain.handle('app:minimize', async () => {
    if (mainWindow) mainWindow.minimize();
  });
  ipcMain.handle('app:close', async () => {
    if (mainWindow) mainWindow.close();
  });
}

function openInApp(url, customTitle = '') {
  const win = new BrowserWindow({
    width: 1320,
    height: 900,
    title: customTitle || '数字化教学平台 · 在线预览',
    autoHideMenuBar: true,
    icon: iconPath(),
    webPreferences: { partition: auth.PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  browserWindows.add(win);
  win.on('closed', () => browserWindows.delete(win));
  win.loadURL(url || BASE);
  return { ok: true };
}

function mcpConfig() {
  const s = store.getSettings();
  const port = s.mcpPort || 39271;
  const exeDir = path.dirname(process.execPath);
  const devRoot = path.join(__dirname, '../..').replace(/\\/g, '/');
  return {
    http: {
      transport: 'http',
      url: `http://127.0.0.1:${port}/mcp`,
      json: {
        mcpServers: { 'xmu-course': { type: 'http', url: `http://127.0.0.1:${port}/mcp` } },
      },
    },
    stdio: {
      transport: 'stdio',
      json: {
        mcpServers: {
          'xmu-course': {
            command: 'node',
            args: [path.join(devRoot, 'mcp/stdio.js').replace(/\\/g, '/')],
          },
        },
      },
      note: `桌面端安装版路径示例：${path.join(exeDir, 'resources', 'app', 'mcp', 'stdio.js')}`,
    },
  };
}

async function restartMcp() {
  const s = store.getSettings();
  if (!s.mcpEnabled) {
    if (mcp.isRunning()) await mcp.stop();
    return { ok: false, message: 'MCP 已关闭' };
  }
  try {
    const port = Number(s.mcpPort) || 39271;
    const info = await mcp.start(port, (opts) => syncService.sync(opts));
    return { ok: true, ...info };
  } catch (e) {
    return { ok: false, message: `端口 ${s.mcpPort} 启动失败：${e.message}` };
  }
}

function setupTray() {
  try {
    tray = new Tray(nativeImage.createFromPath(iconPath() || ''));
    const menu = Menu.buildFromTemplate([
      { label: '打开厦大课程助手', click: () => (mainWindow ? (mainWindow.show(), mainWindow.focus()) : createWindow()) },
      { label: '立即同步', click: () => syncService.sync({ mode: 'auto' }).then(pushState) },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]);
    tray.setToolTip('厦大课程助手');
    tray.setContextMenu(menu);
    tray.on('double-click', () => mainWindow && (mainWindow.show(), mainWindow.focus()));
  } catch {}
}

// 账号类失败（没密码 / 验证码 / 密码错）不自动重试，避免反复开登录窗口拖慢整个程序
const NO_RETRY_REASONS = new Set([
  'no-credentials',
  'captcha',
  'bad-credentials',
  'decrypt',
  'manual-login-required',
]);
let failStreak = 0;
let lastFailReason = '';

function resetSyncBackoff() {
  failStreak = 0;
  lastFailReason = '';
}

function startSchedule() {
  if (syncTimer) clearInterval(syncTimer);
  let lastTry = 0;
  syncTimer = setInterval(async () => {
    const s = store.getSettings();
    const d = store.getData();
    const mins = Number(s.autoSyncMinutes) || 0;
    if (!mins) return;
    if (NO_RETRY_REASONS.has(lastFailReason)) return; // 等用户处理账号
    // 指数退避：5 / 10 / 20 / 40 / 60 分钟
    const backoff = Math.min(60, 5 * Math.pow(2, Math.max(0, failStreak - 1))) * 60000;
    if (Date.now() - lastTry < backoff) return;
    if (!d.updatedAt || Date.now() - d.updatedAt > mins * 60000) {
      lastTry = Date.now();
      const r = await syncService.sync({ mode: 'auto' });
      if (r && r.ok) resetSyncBackoff();
      else {
        failStreak += 1;
        lastFailReason = (r && (r.reason || r.stage)) || 'unknown';
      }
      pushState();
    }
  }, 60 * 1000);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    protocol.handle('xmu-media', (req) => downloader.handleMediaProtocol(req.url));
    store.getSettings();
    store.getData();
    if (!fs.existsSync(files.settings())) store.setSettings({});
    if (!fs.existsSync(files.data())) store.replaceData({});
    setupIpc();
    createWindow();
    setupTray();
    startSchedule();

    syncService.onProgress((p) => broadcast('sync:progress', p));
    downloader.setListener((p) => broadcast('download:progress', p));
    // 下载中途掉线时自动补一次登录，用户不用重进设置
    downloader.setLoginKeeper(async () => {
      const r = await syncService.ensureLogin({ force: true });
      pushState();
      return r;
    });

    // 恢复上次的会话 cookie（平台下发的是 session cookie，不主动存就会丢）
    try {
      const n = await auth.restoreCookies();
      if (n) console.log('[auth] 已恢复', n, '个会话 cookie');
    } catch {}

    await restartMcp();
    pushState();

    const s = store.getSettings();
    if (s.syncOnStart) {
      setTimeout(async () => {
        const d = store.getData();
        const alive = await auth.verifyLogin();
        if (!alive) store.setSettings({ sessionOkAt: 0 });
        // 只在会话有效时自动刷新；未登录就静默等待用户点「同步」，
        // 避免开机自动尝试登录（会消耗账号的认证尝试次数，也可能弹窗口）
        if (!alive) {
          pushState();
          return;
        }
        const r = await syncService.sync({ mode: 'auto' });
        if (!r || !r.ok) {
          failStreak = 1;
          lastFailReason = (r && (r.reason || r.stage)) || 'unknown';
        }
        pushState();
      }, 2500);
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', () => {
    quitting = true;
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !store.getSettings().closeToTray) app.quit();
  });
}
