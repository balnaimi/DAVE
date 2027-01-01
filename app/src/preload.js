'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const { getDomain } = require('tldts-experimental');

const on = (channel, cb) => {
  const handler = (_event, payload) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('blobVideo', {
  // Captured links
  getStreams: () => ipcRenderer.invoke('streams:list'),
  clearStreams: () => ipcRenderer.invoke('streams:clear'),
  removeStreams: (ids) => ipcRenderer.invoke('streams:remove', ids),
  restoreStreams: (pageUrl) => ipcRenderer.invoke('streams:restore', pageUrl),
  getFormats: (payload) => ipcRenderer.invoke('stream:formats', payload),

  // Clean player
  playerToken: () => ipcRenderer.invoke('player:token'),
  allowNavigation: () => ipcRenderer.send('nav:allow'),
  siteKey: (url) => {
    try {
      const u = new URL(String(url || ''));
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      const host = u.hostname.toLowerCase();
      return (getDomain(host) || host).replace(/^www\./, '');
    } catch { return ''; }
  },

  // Maintenance
  clearCache: (opts) => ipcRenderer.invoke('cache:clear', opts || {}),

  // Bookmarks
  bookmarks: () => ipcRenderer.invoke('bookmarks:list'),
  toggleBookmark: (payload) => ipcRenderer.invoke('bookmarks:toggle', payload),
  removeBookmark: (id) => ipcRenderer.invoke('bookmarks:remove', id),
  updateBookmark: (payload) => ipcRenderer.invoke('bookmarks:update', payload),
  clearBookmarks: () => ipcRenderer.invoke('bookmarks:clear'),

  // Browsing history
  pageHistory: () => ipcRenderer.invoke('browsing:history'),
  addPageHistory: (entry) => ipcRenderer.invoke('browsing:history-add', entry),
  removePageHistory: (url) => ipcRenderer.invoke('browsing:history-remove', url),
  clearPageHistory: () => ipcRenderer.invoke('browsing:history-clear'),

  // Continue watching
  watchList: () => ipcRenderer.invoke('watch:list'),
  removeWatch: (id) => ipcRenderer.invoke('watch:remove', id),
  clearWatch: () => ipcRenderer.invoke('watch:clear'),

  // Tabs and session restore
  loadTabs: () => ipcRenderer.invoke('tabs:load'),
  saveTabs: (payload) => ipcRenderer.invoke('tabs:save', payload),
  saveTabsSync: (payload) => ipcRenderer.sendSync('tabs:save-sync', payload),
  closeWindow: () => ipcRenderer.invoke('window:close'),

  // Ad blocking
  adblockState: () => ipcRenderer.invoke('adblock:state'),
  toggleAdblock: () => ipcRenderer.invoke('adblock:toggle'),
  onAdblockStats: (cb) => on('adblock:stats', cb),

  // Downloads
  download: (opts) => ipcRenderer.invoke('download:start', opts),
  cancelDownload: (id) => ipcRenderer.invoke('download:cancel', id),
  pauseDownload: (id) => ipcRenderer.invoke('download:pause', id),
  resumeDownload: (id) => ipcRenderer.invoke('download:resume', id),
  activeDownloads: () => ipcRenderer.invoke('downloads:active'),
  history: () => ipcRenderer.invoke('downloads:history'),
  clearHistory: () => ipcRenderer.invoke('downloads:clear-history'),
  openFolder: (p) => ipcRenderer.invoke('shell:open-folder', p || null),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),

  // Settings
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  chooseFolder: () => ipcRenderer.invoke('dialog:choose-folder'),

  // Tor connection
  torStatus: () => ipcRenderer.invoke('tor:status'),
  retryTor: () => ipcRenderer.invoke('tor:retry'),

  // Updates
  getUpdateState: () => ipcRenderer.invoke('update:state'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),

  // Events
  onStreamFound: (cb) => on('stream:found', cb),
  onStreamSeen: (cb) => on('stream:seen', cb),
  onStreamUpdate: (cb) => on('stream:update', cb),
  onProtectionBlocked: (cb) => on('protection:blocked', cb),
  onQuickDownload: (cb) => on('download:quick', cb),
  onRecordDone: (cb) => on('record:done', cb),
  splitRecording: (file, boundaries) => ipcRenderer.invoke('record:split', { path: file, boundaries }),
  saveRecordSegments: (file, boundaries, duration) => ipcRenderer.invoke('record:segments', { path: file, boundaries, duration }),
  onSnifferStats: (cb) => on('sniffer:stats', cb),
  onDownloadEvent: (cb) => on('download:event', cb),
  onNavOpen: (cb) => on('nav:open', cb),
  onGuideToggle: (cb) => on('guide:toggle', cb),
  onHistoryToggle: (cb) => on('history:toggle', cb),
  onGuestCrashed: (cb) => on('guest:crashed', cb),
  onUpdateState: (cb) => on('update:state', cb),
  onTorStatus: (cb) => on('tor:status', cb),
  onPlayerRefresh: (cb) => on('player:refresh', cb),
  onTabCommand: (cb) => on('tabs:command', cb),
});
