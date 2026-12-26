'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('xmu', {
  getState: () => ipcRenderer.invoke('state:get'),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),
  syncThemeOverlay: (isDark) => ipcRenderer.invoke('theme:overlay', isDark),
  login: () => ipcRenderer.invoke('auth:login'),
  manualLogin: () => ipcRenderer.invoke('auth:manual'),
  logout: () => ipcRenderer.invoke('auth:logout'),
  sync: (opts) => ipcRenderer.invoke('sync:now', opts),
  learn: () => ipcRenderer.invoke('sync:learn'),
  openExternal: (url) => ipcRenderer.invoke('open:external', url),
  openInApp: (url, title) => ipcRenderer.invoke('open:inapp', url, title),
  restartMcp: () => ipcRenderer.invoke('mcp:restart'),
  getMcpConfig: () => ipcRenderer.invoke('mcp:config'),
  exportHomework: () => ipcRenderer.invoke('homework:export'),
  download: (refs, opts) => ipcRenderer.invoke('file:download', refs, opts),
  retryFailedDownloads: () => ipcRenderer.invoke('file:retryFailed'),
  clearFailedDownloads: () => ipcRenderer.invoke('file:clearFailed'),
  getDownloadQueue: () => ipcRenderer.invoke('file:queue'),
  previewFile: (ref) => ipcRenderer.invoke('file:preview', ref),
  cancelDownload: (opts) => ipcRenderer.invoke('file:cancel', opts),
  openDownloaded: (key) => ipcRenderer.invoke('file:open', key),
  revealDownloaded: (key) => ipcRenderer.invoke('file:reveal', key),
  openDownloadDir: () => ipcRenderer.invoke('file:openDir'),
  pickDownloadDir: () => ipcRenderer.invoke('file:pickDir'),
  homeworkDetail: (id) => ipcRenderer.invoke('homework:detail', id),
  downloadHomeworkBundle: (todoIds, opts) => ipcRenderer.invoke('homework:downloadBundle', todoIds, opts),
  downloadHomeworkAnswers: (courseIds) => ipcRenderer.invoke('homework:downloadAnswers', courseIds),
  openPath: (targetPath) => ipcRenderer.invoke('file:openPath', targetPath),
  clearData: () => ipcRenderer.invoke('data:clear'),
  openFolder: () => ipcRenderer.invoke('data:openFolder'),
  minimize: () => ipcRenderer.invoke('app:minimize'),
  close: () => ipcRenderer.invoke('app:close'),
  onState: (cb) => {
    const h = (_e, payload) => cb(payload);
    ipcRenderer.on('state:updated', h);
    return () => ipcRenderer.removeListener('state:updated', h);
  },
  onProgress: (cb) => {
    const h = (_e, payload) => cb(payload);
    ipcRenderer.on('sync:progress', h);
    return () => ipcRenderer.removeListener('sync:progress', h);
  },
  onDownload: (cb) => {
    const h = (_e, payload) => cb(payload);
    ipcRenderer.on('download:progress', h);
    return () => ipcRenderer.removeListener('download:progress', h);
  },
});
