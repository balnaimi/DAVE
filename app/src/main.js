'use strict';

const {
  app, BrowserWindow, Menu, ipcMain, session, shell, dialog, webContents, protocol, clipboard, components, net,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const nodeNet = require('node:net');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
let publicSuffix = null;
try { publicSuffix = require('tldts-experimental'); } catch { /* fallback below */ }

/* ============================== Paths ============================== */

// Custom scheme routed through the main process: bypasses CORS and sets Referer/User-Agent
const MEDIA_SCHEME = 'bvmedia';
protocol.registerSchemesAsPrivileged([{
  scheme: MEDIA_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    stream: true,
    corsEnabled: true,
    bypassCSP: true,
  },
}]);

// Session token: no external site can use the proxy
const MEDIA_TOKEN = crypto.randomBytes(16).toString('hex');

const PARTITION = 'persist:blob-video';
const APP_ROOT = path.join(__dirname, '..');
const UI_DIR = path.join(__dirname, 'ui');
const BIN_DIR = app.isPackaged
  ? path.join(process.resourcesPath, 'bin')
  : path.join(APP_ROOT, 'resources', 'bin');

const CHROME_UA =
  `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ` +
  `Chrome/${process.versions.chrome} Safari/537.36`;

// Browser pages intentionally keep Electron's native user agent. Rewriting it to
// a plain Chrome UA makes Cloudflare Turnstile fail: the top-level page and the
// cross-origin challenge frame then present different identities, and the
// challenge can loop forever after the checkbox is pressed. Media requests try
// the browser's own identity first, then fall back to CHROME_UA; yt-dlp and
// update checks still use the Chrome string.

const fileExists = (p) => { try { fs.accessSync(p); return true; } catch { return false; } };
const YTDLP = fileExists(path.join(BIN_DIR, 'yt-dlp')) ? path.join(BIN_DIR, 'yt-dlp') : 'yt-dlp';
const FFMPEG_DIR = fileExists(path.join(BIN_DIR, 'ffmpeg')) ? BIN_DIR : null;

// Remember which request profile worked for a server so every HLS segment does
// not repeat the same failed identity/referer attempts.
const MEDIA_PROFILE_CACHE_MAX = 200;
const mediaProfileCache = new Map();

// Duration of an audio/video file (in seconds) via ffmpeg
function mediaDurationSync(file) {
  return new Promise((resolve) => {
    if (!FFMPEG_DIR) { resolve(0); return; }
    const proc = spawn(path.join(FFMPEG_DIR, 'ffmpeg'), ['-hide_banner', '-i', file]);
    let err = '';
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', () => resolve(0));
    proc.on('close', () => {
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
      resolve(m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0);
    });
  });
}

function runFfmpeg(bin, args) {
  return new Promise((resolve) => {
    const proc = spawn(bin, args, { stdio: 'ignore' });
    proc.on('error', () => resolve(false));
    proc.on('close', (code) => resolve(code === 0));
  });
}

const WIDEVINE_DIR = app.isPackaged
  ? path.join(process.resourcesPath, 'widevine')
  : path.join(APP_ROOT, 'resources', 'widevine');

const FILTERS_DIR = app.isPackaged
  ? path.join(process.resourcesPath, 'filters')
  : path.join(APP_ROOT, 'resources', 'filters');

/* ============================== State ============================== */

const streams = new Map();      // id -> stream
const MAX_STREAMS = 80;         // list cap so it does not grow while browsing
const variantIndex = new Map();  // quality variant URL -> master id
const hlsByKey = new Map();      // page-scoped normalised HLS URL -> stream id
const hlsVariantKey = new Map(); // page-scoped normalised HLS variant URL -> master id
const hlsVariantName = new Map(); // page-scoped HLS variant host + file name -> master id
const pageArchive = new Map();    // page -> discovered links (not cleared by Clear list)
const downloads = new Map();    // id -> job
const pageSubtitles = new Map(); // page URL -> Map(subtitle URL -> { label, lang, url, automatic })
const stats = { segments: 0, pages: 0 };

// Page-level extraction: used when a site delivers video outside sniffable URLs
const pageExtraction = {
  timers: new Map(),            // guest id -> timer
  sequence: new Map(),          // guest id -> navigation generation
  running: new Set(),           // page URLs currently extracting
  cache: new Map(),             // page URL -> { at, summary }
};
const PAGE_EXTRACT_DELAY = 2500;
const PAGE_EXTRACT_POLL_MS = 2000;
const PAGE_EXTRACT_MAX_POLLS = 8;
const PAGE_EXTRACT_CACHE_MS = 2 * 60 * 1000;
const MEDIA_PAGE_RE = /\.(?:m3u8|mpd|mp4|m4v|webm|mov|mkv|mp3|m4a|ogg|flac|opus|aac|ts|m4s)(?:$|[?#])/i;

// Query parameters that only carry per-request signatures, timestamps or
// session data. They are ignored when comparing HLS playlist URLs so a token
// refresh does not create a second card for the same stream.
const HLS_TOKEN_PARAMS = new Set([
  't', 's', 'e', 'f', 'srv', 'i', 'sp', 'p1', 'p2', 'v', 'asn',
  'token', 'expires', 'expires_in', 'expire', 'exp', 'sig', 'signature',
  'key', 'hash', 'auth', 'auth_key', 'md5', 'md5sig', 'st', 'et', 'hdnts',
  'hdnea', 'ws', 'wst', 'tk', 'ts', 'time', 'timestamp', 'n', 'lsig',
  'sparams', 'fexp', 'ei', 'requiressl', 'mh', 'mm', 'mn', 'ms', 'mt', 'mv',
  'mvi', 'pl', 'rms', 'c', 'cps', 'met', 'xpc', 'fvip', 'epbp', 'keepalive',
  'rqh', 'lsparams', 'lsp', 'pot',
]);

// Variant playlists with these common file names need the exact URL match:
// matching by name alone could hide a different video on the same page.
const GENERIC_HLS_FILES = new Set([
  'index.m3u8', 'master.m3u8', 'playlist.m3u8', 'chunklist.m3u8', 'video.m3u8',
  'stream.m3u8', 'manifest.m3u8', 'source.m3u8', 'media.m3u8', 'hls.m3u8',
  'prog_index.m3u8', 'playlist_b.m3u8',
]);

let mainWindow = null;
let settings = {
  outputDir: '', quality: 'best', autoSniff: true, adblock: true, lang: 'en',
  autoCleanPlayer: false, autoCleanExcluded: [], blockedHosts: [], updateCheck: true,
  playbackRate: 1, recordHistory: true, historyRetentionDays: 0, hardwareAcceleration: true,
  recordAutoStop: true, recordSilenceStop: 0, torEnabled: false,
};
const RECORD_SILENCE_OPTIONS = [0, 10, 30, 60];

// Popups, off-site navigations and redirects are blocked while a page has video.
// These fields keep the state for that guard and for the unified protection count.
let navigationBypassUntil = 0;
let popupsBlocked = 0;
let redirectsBlocked = 0;
const notifiedProtectionHosts = new Set();
const popupAttempts = new Map();
const mediaGuards = new WeakMap();
const MAX_BLOCKED_HOSTS = 300;
const MAX_EXCLUDED_SITES = 200;
const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

const LOCALES = require('./ui/locales.js');
function currentLang() {
  return settings && settings.lang === 'ar' ? 'ar' : 'en';
}
function t(key, vars) {
  const table = LOCALES[currentLang()] || LOCALES.en;
  let text = table[key] !== undefined ? table[key] : (LOCALES.en[key] !== undefined ? LOCALES.en[key] : key);
  if (vars) {
    for (const k of Object.keys(vars)) text = text.split('{' + k + '}').join(String(vars[k]));
  }
  return text;
}

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const historyFile = () => path.join(app.getPath('userData'), 'downloads.json');
const bookmarksFile = () => path.join(app.getPath('userData'), 'bookmarks.json');

function readBookmarks() {
  try {
    const list = JSON.parse(fs.readFileSync(bookmarksFile(), 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

function writeBookmarks(list) {
  try {
    fs.mkdirSync(path.dirname(bookmarksFile()), { recursive: true });
    fs.writeFileSync(bookmarksFile(), JSON.stringify(list.slice(0, 500), null, 2));
  } catch { /* ignore */ }
}

/* ============================== Widevine + migration ============================== */

/** Copies the bundled CDM to the user folder where Chromium looks for it */
function installWidevine() {
  try {
    const manifestPath = path.join(WIDEVINE_DIR, 'manifest.json');
    if (!fileExists(manifestPath)) return false;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const version = String(manifest.version || '');
    if (!version) return false;

    const target = path.join(app.getPath('userData'), 'WidevineCdm', version);
    const soName = 'libwidevinecdm.so';
    const targetSo = path.join(target, '_platform_specific', 'linux_x64', soName);
    if (fileExists(targetSo)) return true;

    fs.mkdirSync(path.join(target, '_platform_specific', 'linux_x64'), { recursive: true });
    fs.copyFileSync(manifestPath, path.join(target, 'manifest.json'));
    fs.copyFileSync(path.join(WIDEVINE_DIR, '_platform_specific', 'linux_x64', soName), targetSo);
    if (process.env.BV_DEBUG === '1') console.log('WIDEVINE installed', version);
    return true;
  } catch { return false; }
}

/**
 * Starts Electron's component updater so Widevine is available in packaged
 * builds too. The bundled CDM copy below remains an offline fallback.
 */
async function prepareWidevine() {
  if (!components || typeof components.whenReady !== 'function') return;
  let timer = null;
  try {
    await Promise.race([
      components.whenReady().finally(() => { if (timer) clearTimeout(timer); }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), 8000);
      }),
    ]);
    if (process.env.BV_DEBUG === '1') console.log('WIDEVINE_READY', JSON.stringify(components.status()));
  } catch (e) {
    if (process.env.BV_DEBUG === '1') console.log('WIDEVINE_READY_FAIL', String((e && e.message) || e));
  }
}

/** Migrate legacy data (Blob Video) to the new name */
function migrateOldData() {
  try {
    const next = app.getPath('userData');
    // Only migrate when the new folder is actually fresh
    if (fileExists(path.join(next, 'settings.json'))) return;

    for (const legacyName of ['Blob Browser', 'Blob Video']) {
      const prev = path.join(path.dirname(next), legacyName);
      if (next === prev || !fs.existsSync(prev)) continue;
      fs.mkdirSync(next, { recursive: true });
      for (const entry of ['settings.json', 'downloads.json', 'bookmarks.json', 'player.log']) {
        const from = path.join(prev, entry);
        if (fs.existsSync(from)) fs.copyFileSync(from, path.join(next, entry));
      }
      const partsFrom = path.join(prev, 'Partitions');
      if (fs.existsSync(partsFrom)) {
        fs.cpSync(partsFrom, path.join(next, 'Partitions'), { recursive: true, errorOnExist: false, force: false });
      }
      if (process.env.BV_DEBUG === '1') console.log('MIGRATED from', prev);
      break;
    }
  } catch { /* ignore */ }
}

/** Keeps a settings array of hostnames clean and bounded */
function cleanHostList(value, limit = MAX_BLOCKED_HOSTS) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of value) {
    const host = String(raw || '').trim().toLowerCase().replace(/^www\./i, '');
    if (!host || host.length > 253 || seen.has(host)) continue;
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host)) continue;
    seen.add(host);
    out.push(host);
    if (out.length >= limit) break;
  }
  return out;
}

function loadSettings() {
  try {
    Object.assign(settings, JSON.parse(fs.readFileSync(settingsFile(), 'utf8')));
  } catch { /* first run */ }
  if (!settings.outputDir) settings.outputDir = path.join(app.getPath('downloads'), 'DAVE');
  settings.autoCleanPlayer = settings.autoCleanPlayer === true;
  settings.updateCheck = settings.updateCheck !== false;
  settings.autoCleanExcluded = cleanHostList(settings.autoCleanExcluded, MAX_EXCLUDED_SITES);
  settings.blockedHosts = cleanHostList(settings.blockedHosts, MAX_BLOCKED_HOSTS);
  settings.playbackRate = PLAYBACK_RATES.includes(Number(settings.playbackRate))
    ? Number(settings.playbackRate) : 1;
  settings.recordHistory = settings.recordHistory !== false;
  settings.recordAutoStop = settings.recordAutoStop !== false;
  const recordSilenceStop = Number(settings.recordSilenceStop);
  settings.recordSilenceStop = RECORD_SILENCE_OPTIONS.includes(recordSilenceStop) ? recordSilenceStop : 0;
  settings.torEnabled = settings.torEnabled === true;
  settings.historyRetentionDays = HISTORY_RETENTION_OPTIONS.includes(Number(settings.historyRetentionDays))
    ? Number(settings.historyRetentionDays) : 0;
  settings.hardwareAcceleration = settings.hardwareAcceleration !== false;
  delete settings.adblockAllowedSites;
  adblockState.enabled = settings.adblock !== false;
  try { fs.mkdirSync(settings.outputDir, { recursive: true }); } catch { /* ignore */ }
}

/**
 * Reads the acceleration preference before Electron starts its GPU process.
 * app.disableHardwareAcceleration() only works before the ready event.
 */
function startupHardwareAcceleration() {
  try {
    const early = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    return early && early.hardwareAcceleration !== false;
  } catch { return true; }
}

function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
  } catch { /* ignore */ }
}

/* ============================== Tor connection ============================== */

const TOR_BUNDLE_DIR = path.join(BIN_DIR, 'tor-bundle');
const TOR_BIN = path.join(TOR_BUNDLE_DIR, 'tor', 'tor');
const TOR_BUNDLE_LIB_DIR = path.join(TOR_BUNDLE_DIR, 'tor');
const TOR_BUNDLE_DATA_DIR = path.join(TOR_BUNDLE_DIR, 'data');
const TOR_BOOT_TIMEOUT = 120000;
// If the proxy cannot be applied, point Chromium at a closed loopback port
// instead of leaving traffic on the normal connection.
const TOR_FAIL_CLOSED = 'socks5://127.0.0.1:1';

const torDataDir = () => path.join(app.getPath('userData'), 'tor');
const torEmptyConf = () => path.join(app.getPath('userData'), 'tor-empty.conf');

let torProc = null;
let torPort = 0;
let torBootTimer = null;
let torProxySwitching = false;
let torCommandQueue = Promise.resolve();
let startupUpdateDone = false;
let torSeq = 0;
let torLogTail = [];
let torState = { state: 'off', progress: 0, errorCode: '', errorDetail: '' };
const torGuardedSessions = new WeakSet();

/** Reads the Tor preference before Electron starts its network service. */
function startupTorEnabled() {
  try {
    const early = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    return Boolean(early && early.torEnabled === true);
  } catch { return false; }
}

function torViewState() {
  return {
    enabled: settings.torEnabled === true,
    state: torState.state,
    progress: Number(torState.progress) || 0,
    errorCode: torState.errorCode || '',
    errorDetail: torState.errorDetail || '',
    seq: torSeq,
  };
}

function pushTorState() {
  torSeq += 1;
  const state = torViewState();
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('tor:status', state);
  } catch { /* ignore */ }
  try { maybeStartStartupUpdateCheck(); } catch { /* ignore */ }
}

function torSetState(state, progress = 0) {
  torState.state = state;
  torState.progress = Number(progress) || 0;
  if (state !== 'error') {
    torState.errorCode = '';
    torState.errorDetail = '';
  }
  pushTorState();
}

function torSetError(code, detail) {
  torState.state = 'error';
  torState.errorCode = String(code || 'failed');
  torState.errorDetail = String(detail || '').slice(0, 500);
  if (torBootTimer) {
    clearTimeout(torBootTimer);
    torBootTimer = null;
  }
  try { logPlayer(`TOR_ERROR ${torState.errorCode} ${torState.errorDetail}`); } catch { /* ignore */ }
  pushTorState();
}

function torErrorDetail(fallback) {
  for (let i = torLogTail.length - 1; i >= 0; i -= 1) {
    if (/\[(?:warn|err|error)\]/i.test(torLogTail[i])) return String(torLogTail[i]).slice(0, 500);
  }
  const tail = torLogTail.slice(-2).join(' | ');
  return String(tail || fallback || '').slice(0, 500);
}

function torLogLine(line) {
  const text = String(line || '').trim();
  if (!text) return;
  torLogTail.push(text);
  if (torLogTail.length > 30) torLogTail.shift();
  const bootstrap = /Bootstrapped (\d+)%/.exec(text);
  if (!bootstrap) return;
  const progress = Math.max(0, Math.min(100, Number(bootstrap[1]) || 0));
  if (progress >= 100) {
    clearTimeout(torBootTimer);
    torBootTimer = null;
    torState.state = 'connected';
    torState.progress = 100;
    torState.errorCode = '';
    torState.errorDetail = '';
    try { logPlayer('TOR_CONNECTED'); } catch { /* ignore */ }
    pushTorState();
    return;
  }
  if (torState.state === 'error') return;
  const changed = torState.state !== 'connecting' || torState.progress !== progress;
  torState.state = 'connecting';
  torState.progress = progress;
  if (changed) pushTorState();
}

function torBinaryAvailable() {
  try {
    fs.accessSync(TOR_BIN, fs.constants.X_OK);
    for (const name of ['libssl.so.3', 'libcrypto.so.3', 'libevent-2.1.so.7']) {
      fs.accessSync(path.join(TOR_BUNDLE_LIB_DIR, name));
    }
    for (const name of ['geoip', 'geoip6']) {
      fs.accessSync(path.join(TOR_BUNDLE_DATA_DIR, name));
    }
    return true;
  } catch { return false; }
}

function torSessions() {
  const list = [session.defaultSession, session.fromPartition(PARTITION)];
  try { list.push(session.fromPartition('bv-proxy')); } catch { /* ignore */ }
  return [...new Set(list)];
}

/**
 * Cancels new web requests while the session proxy is being replaced. The
 * browser partition uses the hook inside attachAdblock instead (Chromium only
 * allows one onBeforeRequest listener per session).
 */
function installTorRequestGuard(ses) {
  if (!ses || ses === session.fromPartition(PARTITION) || torGuardedSessions.has(ses)) return;
  torGuardedSessions.add(ses);
  try {
    ses.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (_details, callback) => {
      callback(torProxySwitching ? { cancel: true } : {});
    });
  } catch { /* ignore */ }
}

async function applyTorProxyRules(proxyRules) {
  let ok = true;
  const config = proxyRules ? { mode: 'fixed_servers', proxyRules } : { mode: 'direct' };
  for (const ses of torSessions()) {
    try {
      if (ses !== session.fromPartition(PARTITION)) installTorRequestGuard(ses);
      await ses.setProxy(config);
      try { await ses.closeAllConnections(); } catch { /* ignore */ }
    } catch { ok = false; }
  }
  return ok;
}

function syncTorComponents() {
  try {
    if (components) components.updatesEnabled = !settings.torEnabled;
  } catch { /* component updater unavailable */ }
}

function torWebRtcPolicy() {
  return settings.torEnabled ? 'disable_non_proxied_udp' : 'default';
}

function applyTorWebRtcPolicy() {
  const policy = torWebRtcPolicy();
  try {
    for (const wc of webContents.getAllWebContents()) {
      try { wc.setWebRTCIPHandlingPolicy(policy); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/** Downloads use separate yt-dlp processes; stop their network before Tor changes. */
function pauseTorDownloads() {
  let paused = 0;
  try {
    for (const job of downloads.values()) {
      if (!job || job.cancelled) continue;
      if (!['starting', 'downloading', 'resuming', 'retrying'].includes(job.status)) continue;
      if (job.pauseRequested) continue;
      if (!job.proc && !job.launching && !job.retryTimer) continue;
      try { if (pauseDownload(job.id)) paused += 1; } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return paused;
}

function enqueueTor(task) {
  const next = torCommandQueue.then(task, task);
  torCommandQueue = next.catch(() => {});
  return next;
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = nodeNet.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('No free port'))));
    });
  });
}

function spawnTorProcess(port) {
  let dataDir;
  let conf;
  try {
    dataDir = torDataDir();
    conf = torEmptyConf();
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dataDir, 0o700); } catch { /* ignore */ }
    fs.writeFileSync(conf, '', { mode: 0o600 });
  } catch (e) {
    torSetError('data', String((e && e.message) || e));
    return false;
  }

  torLogTail = [];
  const args = [
    '--defaults-torrc', conf,
    '-f', conf,
    '--SocksPort', `127.0.0.1:${port}`,
    '--DataDirectory', dataDir,
    '--GeoIPFile', path.join(TOR_BUNDLE_DATA_DIR, 'geoip'),
    '--GeoIPv6File', path.join(TOR_BUNDLE_DATA_DIR, 'geoip6'),
    '--Log', 'notice stdout',
    '--ClientOnly', '1',
    '--__OwningControllerProcess', String(process.pid),
  ];
  let proc;
  try {
    proc = spawn(TOR_BIN, args, {
      cwd: TOR_BUNDLE_DIR,
      env: {
        ...process.env,
        LD_LIBRARY_PATH: [TOR_BUNDLE_LIB_DIR, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    torSetError('spawn', String((e && e.message) || e));
    return false;
  }

  torProc = proc;
  torState.state = 'connecting';
  torState.progress = 0;
  torState.errorCode = '';
  torState.errorDetail = '';
  pushTorState();
  torBootTimer = setTimeout(() => {
    torBootTimer = null;
    if (torProc !== proc) return;
    torSetError('timeout', 'Tor did not finish connecting within 120 seconds.');
  }, TOR_BOOT_TIMEOUT);

  const makeConsumer = () => {
    let pending = '';
    return (chunk) => {
      if (torProc !== proc) return;
      pending += String(chunk);
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || '';
      for (const line of lines) torLogLine(line);
      if (pending.length > 4000) pending = pending.slice(-4000);
    };
  };
  if (proc.stdout) proc.stdout.setEncoding('utf8');
  if (proc.stderr) proc.stderr.setEncoding('utf8');
  if (proc.stdout) proc.stdout.on('data', makeConsumer());
  if (proc.stderr) proc.stderr.on('data', makeConsumer());
  proc.on('error', (e) => {
    if (torProc !== proc) return;
    torProc = null;
    torSetError('spawn', String((e && e.message) || e));
  });
  proc.on('exit', (code, signal) => {
    if (torProc !== proc) return;
    torProc = null;
    const fallback = `Tor exited with code ${code == null ? '?' : code}${signal ? ` (${signal})` : ''}`;
    torSetError('exit', torErrorDetail(fallback));
  });
  return true;
}

function stopTorProcess() {
  return new Promise((resolve) => {
    const proc = torProc;
    torProc = null;
    if (torBootTimer) {
      clearTimeout(torBootTimer);
      torBootTimer = null;
    }
    if (!proc) { resolve(); return; }
    if (proc.exitCode !== null || proc.signalCode !== null) { resolve(); return; }
    let finished = false;
    let killTimer = null;
    const done = () => {
      if (finished) return;
      finished = true;
      if (killTimer) clearTimeout(killTimer);
      resolve();
    };
    proc.once('exit', done);
    try {
      proc.kill('SIGTERM');
    } catch {
      done();
      return;
    }
    killTimer = setTimeout(() => {
      if (finished) return;
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      setTimeout(done, 300);
    }, 3000);
  });
}

async function startTorEngine() {
  if (!settings.torEnabled) return;
  torProxySwitching = true;
  let keepBlocking = false;
  try {
    torSetState('starting');
    await stopTorProcess();
    torPort = 0;
    if (!torBinaryAvailable()) {
      const closed = await applyTorProxyRules(TOR_FAIL_CLOSED);
      keepBlocking = !closed;
      torSetError('missing', 'The bundled Tor program is missing or not executable.');
      return;
    }
    let port = 0;
    try {
      port = await findFreePort();
    } catch (e) {
      const closed = await applyTorProxyRules(TOR_FAIL_CLOSED);
      keepBlocking = !closed;
      torSetError('port', String((e && e.message) || e));
      return;
    }
    torPort = port;
    if (!(await applyTorProxyRules(`socks5://127.0.0.1:${port}`))) {
      torPort = 0;
      const closed = await applyTorProxyRules(TOR_FAIL_CLOSED);
      keepBlocking = !closed;
      torSetError('proxy', 'Tor proxy settings could not be applied.');
      return;
    }
    if (!spawnTorProcess(port)) {
      const closed = await applyTorProxyRules(TOR_FAIL_CLOSED);
      keepBlocking = !closed;
      torPort = 0;
    }
  } catch (e) {
    try {
      const closed = await applyTorProxyRules(TOR_FAIL_CLOSED);
      keepBlocking = !closed;
    } catch {
      keepBlocking = true;
    }
    torSetError('failed', String((e && e.message) || e));
  } finally {
    torProxySwitching = keepBlocking;
  }
}

async function stopTorEngine() {
  torProxySwitching = true;
  try {
    torState.state = 'stopping';
    torState.progress = 0;
    pushTorState();
    await applyTorProxyRules('');
    torProxySwitching = false;
    await stopTorProcess();
    torPort = 0;
    torState.state = 'off';
    torState.progress = 0;
    torState.errorCode = '';
    torState.errorDetail = '';
    try { logPlayer('TOR_DISABLED'); } catch { /* ignore */ }
    pushTorState();
  } catch (e) {
    torProxySwitching = false;
    try { await stopTorProcess(); } catch { /* ignore */ }
    torPort = 0;
    torState.state = 'off';
    torState.progress = 0;
    torState.errorCode = '';
    torState.errorDetail = '';
    pushTorState();
  }
}

function setTorEnabled(enabled) {
  const want = enabled === true;
  return enqueueTor(async () => {
    if (settings.torEnabled === want) return torViewState();
    settings.torEnabled = want;
    saveSettings();
    if (want) {
      syncTorComponents();
      applyTorWebRtcPolicy();
      pauseTorDownloads();
      await startTorEngine();
    } else {
      pauseTorDownloads();
      await stopTorEngine();
      applyTorWebRtcPolicy();
      syncTorComponents();
    }
    return torViewState();
  });
}

function retryTor() {
  return enqueueTor(async () => {
    if (!settings.torEnabled || torState.state === 'connected') return torViewState();
    await startTorEngine();
    return torViewState();
  });
}

function readHistory() {
  try { return JSON.parse(fs.readFileSync(historyFile(), 'utf8')).slice(0, 60); } catch { return []; }
}

function writeHistory(list) {
  try {
    fs.mkdirSync(path.dirname(historyFile()), { recursive: true });
    fs.writeFileSync(historyFile(), JSON.stringify(list.slice(0, 60), null, 2));
  } catch { /* ignore */ }
}

/* ============================== Browsing history ============================== */

const browseHistoryFile = () => path.join(app.getPath('userData'), 'browsing-history.json');
const MAX_BROWSE_HISTORY = 1000;
const HISTORY_RETENTION_OPTIONS = [0, 7, 30, 90, 365];
let browseHistoryCache = null;

function browseHistoryRetentionMs() {
  const days = Number(settings.historyRetentionDays) || 0;
  return days > 0 ? days * 24 * 60 * 60 * 1000 : 0;
}

function pruneBrowseHistory() {
  const maxAge = browseHistoryRetentionMs();
  browseHistoryCache = null;
  if (!maxAge) {
    readBrowseHistory();
    return false;
  }
  readBrowseHistory();
  return true;
}

function normalizeBrowseUrl(value) {
  try {
    const u = new URL(String(value || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (!u.hostname || u.href.length > 8192) return '';
    return u.href;
  } catch { return ''; }
}

function browseTitleFallback(url) {
  try { return new URL(url).host.replace(/^www\./i, '') || url; } catch { return String(url || ''); }
}

function cleanBrowseTitle(value) {
  let title = String(value || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (title.length > 300) title = `${title.slice(0, 297)}...`;
  return title;
}

function readBrowseHistory() {
  if (Array.isArray(browseHistoryCache)) return browseHistoryCache;
  let rows = [];
  try { rows = JSON.parse(fs.readFileSync(browseHistoryFile(), 'utf8')); } catch { /* first run */ }
  if (!Array.isArray(rows)) rows = [];
  const seen = new Set();
  const clean = [];
  const maxAge = browseHistoryRetentionMs();
  const cutoff = maxAge ? Date.now() - maxAge : 0;
  let dropped = false;
  for (const item of rows) {
    const url = normalizeBrowseUrl(item && item.url);
    if (!url || seen.has(url)) continue;
    const visitedAt = Number(item && item.visitedAt);
    if (!Number.isFinite(visitedAt) || visitedAt <= 0) continue;
    if (cutoff && visitedAt < cutoff) {
      dropped = true;
      continue;
    }
    seen.add(url);
    clean.push({
      url,
      title: cleanBrowseTitle(item && item.title) || browseTitleFallback(url),
      visitedAt,
    });
  }
  clean.sort((a, b) => b.visitedAt - a.visitedAt);
  browseHistoryCache = clean.slice(0, MAX_BROWSE_HISTORY);
  if (dropped) writeBrowseHistory(browseHistoryCache);
  return browseHistoryCache;
}

function writeBrowseHistory(list) {
  try {
    const clean = Array.isArray(list) ? list.slice(0, MAX_BROWSE_HISTORY) : [];
    browseHistoryCache = clean;
    fs.mkdirSync(path.dirname(browseHistoryFile()), { recursive: true });
    fs.writeFileSync(browseHistoryFile(), JSON.stringify(clean, null, 2));
    return true;
  } catch { return false; }
}

function addBrowseHistory(rawUrl, rawTitle) {
  if (!settings.recordHistory) return false;
  const url = normalizeBrowseUrl(rawUrl);
  if (!url) return false;
  const list = readBrowseHistory();
  const index = list.findIndex((item) => item.url === url);
  let previousTitle = '';
  if (index >= 0) {
    previousTitle = list[index].title;
    list.splice(index, 1);
  }
  const title = cleanBrowseTitle(rawTitle) || previousTitle || browseTitleFallback(url);
  list.unshift({ url, title, visitedAt: Date.now() });
  if (list.length > MAX_BROWSE_HISTORY) list.length = MAX_BROWSE_HISTORY;
  writeBrowseHistory(list);
  return true;
}

function removeBrowseHistory(rawUrl) {
  const url = normalizeBrowseUrl(rawUrl);
  const list = readBrowseHistory();
  if (!url) return list;
  const index = list.findIndex((item) => item.url === url);
  if (index >= 0) {
    list.splice(index, 1);
    writeBrowseHistory(list);
  }
  return list;
}

function clearBrowseHistory() {
  return writeBrowseHistory([]);
}

/* ============================== Tab session ============================== */

const tabsSessionFile = () => path.join(app.getPath('userData'), 'tabs.json');
const MAX_SESSION_TABS = 50;
const MAX_SESSION_URL = 8192;
const MAX_SESSION_TITLE = 300;

function sanitizeSessionUrl(value) {
  const text = String(value || '').trim();
  if (text === 'dave:start') return text;
  try {
    const u = new URL(text);
    if (!/^https?:$/.test(u.protocol)) return '';
    if (!u.hostname || text.length > MAX_SESSION_URL) return '';
    return text;
  } catch { return ''; }
}

function sanitizeSessionTitle(value) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SESSION_TITLE);
}

function sanitizeSession(input) {
  const list = input && Array.isArray(input.tabs) ? input.tabs : [];
  const tabs = [];
  for (const raw of list.slice(0, MAX_SESSION_TABS)) {
    let url = '';
    let title = '';
    if (typeof raw === 'string') {
      url = sanitizeSessionUrl(raw);
    } else if (raw && typeof raw === 'object') {
      url = sanitizeSessionUrl(raw.url);
      title = sanitizeSessionTitle(raw.title);
    }
    if (!url) continue;
    tabs.push({ url, title: url === 'dave:start' ? '' : title });
  }
  let active = Number(input && input.active);
  if (!Number.isFinite(active) || active < 0) active = 0;
  active = Math.floor(active);
  if (tabs.length && active >= tabs.length) active = tabs.length - 1;
  if (!tabs.length) active = 0;
  return { tabs, active };
}

function readSessionTabs() {
  try {
    return sanitizeSession(JSON.parse(fs.readFileSync(tabsSessionFile(), 'utf8')));
  } catch { return { tabs: [], active: 0 }; }
}

function writeSessionTabs(payload) {
  try {
    const clean = sanitizeSession(payload);
    fs.mkdirSync(path.dirname(tabsSessionFile()), { recursive: true });
    fs.writeFileSync(tabsSessionFile(), JSON.stringify(clean, null, 2));
    return true;
  } catch { return false; }
}

/* ============================== Subtitles ============================== */

const MAX_SUBTITLE_PAGES = 60;
const MAX_PAGE_SUBTITLES = 16;
const SUBTITLE_EXT_RE = /\.(vtt|srt)(?:$|[?#])/i;
const SUBTITLE_LANG_NAMES = {
  arabic: 'ar', english: 'en', french: 'fr', spanish: 'es', german: 'de', turkish: 'tr',
  russian: 'ru', portuguese: 'pt', italian: 'it', dutch: 'nl', persian: 'fa', urdu: 'ur',
  hindi: 'hi', indonesian: 'id', malay: 'ms', chinese: 'zh', japanese: 'ja', korean: 'ko',
  hebrew: 'he', swedish: 'sv', norwegian: 'no', danish: 'da', polish: 'pl', ukrainian: 'uk',
  romanian: 'ro', greek: 'el', thai: 'th', vietnamese: 'vi',
};

function subtitlePageKey(url) {
  try {
    const u = new URL(String(url || ''));
    u.hash = '';
    return u.href;
  } catch { return ''; }
}

function subtitleLangFromUrl(url) {
  try {
    const u = new URL(url);
    for (const key of ['lang', 'language', 'locale', 'lng', 'srclang', 'lo']) {
      const value = u.searchParams.get(key);
      if (value && /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})?$/i.test(value.trim())) {
        return value.trim().slice(0, 16).toLowerCase();
      }
    }
    let stem = (u.pathname.split('/').filter(Boolean).pop() || '').replace(SUBTITLE_EXT_RE, '');
    try { stem = decodeURIComponent(stem); } catch { /* ignore */ }
    const named = /(?:^|[^a-z])(arabic|english|french|spanish|german|turkish|russian|portuguese|italian|dutch|persian|urdu|hindi|indonesian|malay|chinese|japanese|korean|hebrew|swedish|norwegian|danish|polish|ukrainian|romanian|greek|thai|vietnamese)(?=$|[^a-z])/i.exec(stem);
    if (named) return SUBTITLE_LANG_NAMES[named[1].toLowerCase()] || '';
    const code = /(?:^|[._\-\/])([a-z]{2})(?:[._\-\/]|$)/i.exec(stem);
    return code ? code[1].toLowerCase() : '';
  } catch { return ''; }
}

function subtitleLabelFromUrl(url) {
  try {
    const u = new URL(url);
    let last = u.pathname.split('/').filter(Boolean).pop() || '';
    try { last = decodeURIComponent(last); } catch { /* ignore */ }
    last = last.replace(SUBTITLE_EXT_RE, '').replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!last || /^(subtitles?|captions?|tracks?|sub|vtt|srt)$/i.test(last)) {
      return subtitleLangFromUrl(url) || 'Subtitles';
    }
    return last.slice(0, 80);
  } catch { return 'Subtitles'; }
}

function rememberPageSubtitle(pageUrl, sub) {
  const page = subtitlePageKey(pageUrl);
  if (!page || !/^https?:/i.test(String(pageUrl || ''))) return false;
  const url = String((sub && sub.url) || '');
  if (!/^https?:\/\//i.test(url)) return false;
  const norm = url.split('#')[0];

  let bucket = pageSubtitles.get(page);
  if (!bucket) {
    bucket = new Map();
    pageSubtitles.set(page, bucket);
    while (pageSubtitles.size > MAX_SUBTITLE_PAGES) {
      pageSubtitles.delete(pageSubtitles.keys().next().value);
    }
  }
  if (bucket.has(norm)) return false;

  let label = String((sub && sub.label) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!label) label = subtitleLabelFromUrl(url);
  let lang = String((sub && sub.lang) || '').replace(/\s+/g, '').trim().slice(0, 16).toLowerCase();
  if (!lang) lang = subtitleLangFromUrl(url);

  bucket.set(norm, {
    label,
    lang,
    url,
    automatic: Boolean(sub && sub.automatic),
    source: String((sub && sub.source) || 'site'),
    at: Date.now(),
  });
  while (bucket.size > MAX_PAGE_SUBTITLES) {
    bucket.delete(bucket.keys().next().value);
  }
  return true;
}

function rememberPageSubtitles(pageUrl, list) {
  for (const sub of Array.isArray(list) ? list : []) {
    try { rememberPageSubtitle(pageUrl, sub); } catch { /* ignore */ }
  }
}

function subtitlesForPage(pageUrl) {
  const bucket = pageSubtitles.get(subtitlePageKey(pageUrl));
  if (!bucket) return [];
  return [...bucket.values()].map(({ label, lang, url, automatic }) => ({ label, lang, url, automatic }));
}

/** Remembers whole .vtt/.srt files fetched by the page (HLS subtitle segments are ignored). */
function rememberSubtitleFromDetails(details) {
  const url = String((details && details.url) || '');
  if (!/^https?:/i.test(url) || !SUBTITLE_EXT_RE.test(url)) return;
  // HLS subtitle playlists are often split into sequential files. Those are
  // already shown by the player through the manifest, so do not list them.
  if (/sequence\d*|seg(?:ment)?[-_]?\d+|chunk[-_]?\d+|frag(?:ment)?[-_]?\d+/i.test(url)) return;
  const page = pageInfoOf(details).url || requestFrameUrl(details);
  if (!page) return;
  rememberPageSubtitle(page, {
    url,
    label: subtitleLabelFromUrl(url),
    lang: subtitleLangFromUrl(url),
    source: 'network',
  });
}

/* ============================== Watch positions ============================== */

const positionsFile = () => path.join(app.getPath('userData'), 'positions.json');
const MAX_WATCH_POSITIONS = 500;
const POSITION_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
let watchPositions = null;

function loadWatchPositions() {
  if (watchPositions) return watchPositions;
  let data = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(positionsFile(), 'utf8'));
    if (parsed && typeof parsed === 'object') data = parsed;
  } catch { /* first use */ }
  const now = Date.now();
  for (const [key, value] of Object.entries(data)) {
    const time = Number(value && value.time);
    const duration = Number(value && value.duration);
    const at = Number(value && value.at);
    if (!Number.isFinite(time) || !Number.isFinite(duration) || time < 1 || duration < 1
      || !Number.isFinite(at) || now - at > POSITION_MAX_AGE_MS) {
      delete data[key];
    }
  }
  watchPositions = data;
  return watchPositions;
}

function writeWatchPositions() {
  if (!watchPositions) return;
  try {
    const entries = Object.entries(watchPositions)
      .sort((a, b) => (Number(b[1] && b[1].at) || 0) - (Number(a[1] && a[1].at) || 0))
      .slice(0, MAX_WATCH_POSITIONS);
    watchPositions = Object.fromEntries(entries);
    fs.mkdirSync(path.dirname(positionsFile()), { recursive: true });
    fs.writeFileSync(positionsFile(), JSON.stringify(watchPositions, null, 2));
  } catch { /* ignore */ }
}

function watchPositionId(key) {
  return crypto.createHash('sha1').update(String(key || '')).digest('hex');
}

function getWatchPosition(key) {
  if (!key) return null;
  const value = loadWatchPositions()[watchPositionId(key)];
  if (!value) return null;
  return { time: Number(value.time) || 0, duration: Number(value.duration) || 0, at: Number(value.at) || 0 };
}

function setWatchPosition(key, time, duration, meta = null) {
  if (!key) return false;
  const t = Number(time);
  const d = Number(duration);
  if (!Number.isFinite(t) || !Number.isFinite(d) || t < 1 || d < 1) return false;
  const positions = loadWatchPositions();
  const id = watchPositionId(key);
  const previous = positions[id] || {};
  const next = {
    time: Math.round(t * 100) / 100,
    duration: Math.round(d * 100) / 100,
    at: Date.now(),
  };
  for (const field of ['page', 'title', 'src', 'ref', 'type']) {
    const incoming = meta && meta[field];
    if (incoming !== undefined || previous[field] !== undefined) {
      if (incoming !== undefined) {
        if (field === 'title') {
          const title = String(incoming || '').replace(/\s+/g, ' ').trim().slice(0, 200);
          if (title) next.title = title;
        } else if (field === 'type') {
          if (['hls', 'dash', 'file'].includes(String(incoming))) next.type = String(incoming);
        } else {
          try {
            const parsed = new URL(String(incoming || ''));
            if (/^(https?|file):$/i.test(parsed.protocol)) {
              next[field] = parsed.href.slice(0, field === 'src' ? 4000 : 2000);
            }
          } catch { /* ignore invalid URL metadata */ }
        }
      }
      if (next[field] === undefined && previous[field] !== undefined) next[field] = previous[field];
    }
  }
  next.key = String(key).slice(0, 4000);
  positions[id] = next;
  writeWatchPositions();
  return true;
}

function clearWatchPosition(key) {
  if (!key) return false;
  const positions = loadWatchPositions();
  const id = watchPositionId(key);
  if (!positions[id]) return false;
  delete positions[id];
  writeWatchPositions();
  return true;
}

function listWatchPositions() {
  const positions = loadWatchPositions();
  const out = [];
  for (const [id, value] of Object.entries(positions)) {
    if (!value || !value.key || !value.src) continue;
    const time = Number(value.time) || 0;
    const duration = Number(value.duration) || 0;
    if (!(time > 0) || !(duration > 0)) continue;
    // Keep the list in sync with the player: only positions that the player
    // would actually resume are useful here.
    if (time < 10 || duration - time < 10) continue;
    let host = '';
    try { host = new URL(value.page || value.ref || value.src).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
    out.push({
      id,
      key: value.key,
      title: value.title || host || '',
      pageUrl: value.page || '',
      streamUrl: value.src,
      type: value.type || 'file',
      ref: value.ref || '',
      time,
      duration,
      progress: Math.max(0, Math.min(1, time / duration)),
      at: Number(value.at) || 0,
    });
  }
  return out.sort((a, b) => (b.at || 0) - (a.at || 0));
}

function removeWatchPositionById(id) {
  if (!id) return false;
  const positions = loadWatchPositions();
  if (!positions[id]) return false;
  delete positions[id];
  writeWatchPositions();
  return true;
}

function clearAllWatchPositions() {
  watchPositions = {};
  writeWatchPositions();
  return true;
}

/* ======================== Per-video player preferences ======================== */

const playerPrefsFile = () => path.join(app.getPath('userData'), 'player-prefs.json');
const MAX_PLAYER_PREFS = 500;
const PLAYER_PREFS_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;
let playerPrefs = null;

function cleanAudioPref(value) {
  if (!value || typeof value !== 'object') return null;
  const language = String(value.language || '').trim().slice(0, 40);
  const label = String(value.label || '').trim().slice(0, 100);
  const roles = Array.isArray(value.roles)
    ? value.roles.map((role) => String(role || '').trim().slice(0, 40)).filter(Boolean).slice(0, 6)
    : [];
  const channels = Number(value.channelsCount);
  if (!language && !label && !roles.length) return null;
  const out = { language, label, roles };
  if (Number.isFinite(channels) && channels > 0) out.channelsCount = channels;
  return out;
}

function cleanSubtitlePref(value) {
  if (!value || typeof value !== 'object') return null;
  if (String(value.mode || '') === 'off') return { mode: 'off' };
  if (String(value.mode || '') !== 'on') return null;
  const label = String(value.label || '').trim().slice(0, 100);
  const language = String(value.language || '').trim().slice(0, 20);
  const kind = String(value.kind || '').trim().slice(0, 20);
  let url = '';
  try {
    const parsed = new URL(String(value.url || ''));
    if (/^https?:$/i.test(parsed.protocol)) url = parsed.href.slice(0, 2000);
  } catch { /* no URL */ }
  if (!label && !language && !url) return null;
  return { mode: 'on', label, language, kind, url };
}

function loadPlayerPrefs() {
  if (playerPrefs) return playerPrefs;
  let data = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(playerPrefsFile(), 'utf8'));
    if (parsed && typeof parsed === 'object') data = parsed;
  } catch { /* first use */ }
  const now = Date.now();
  for (const [id, value] of Object.entries(data)) {
    const at = Number(value && value.at);
    const audio = cleanAudioPref(value && value.audio);
    const subtitle = cleanSubtitlePref(value && value.subtitle);
    if (!Number.isFinite(at) || now - at > PLAYER_PREFS_MAX_AGE_MS || (!audio && !subtitle)) {
      delete data[id];
      continue;
    }
    const next = { at };
    if (audio) next.audio = audio;
    if (subtitle) next.subtitle = subtitle;
    data[id] = next;
  }
  playerPrefs = data;
  return playerPrefs;
}

function writePlayerPrefs() {
  if (!playerPrefs) return;
  try {
    const entries = Object.entries(playerPrefs)
      .sort((a, b) => (Number(b[1] && b[1].at) || 0) - (Number(a[1] && a[1].at) || 0))
      .slice(0, MAX_PLAYER_PREFS);
    playerPrefs = Object.fromEntries(entries);
    fs.mkdirSync(path.dirname(playerPrefsFile()), { recursive: true });
    fs.writeFileSync(playerPrefsFile(), JSON.stringify(playerPrefs, null, 2));
  } catch { /* ignore */ }
}

function getPlayerPrefs(key) {
  if (!key) return null;
  const value = loadPlayerPrefs()[watchPositionId(key)];
  if (!value) return null;
  return {
    ...(value.audio ? { audio: value.audio } : {}),
    ...(value.subtitle ? { subtitle: value.subtitle } : {}),
  };
}

function setPlayerPrefs(key, patch = {}) {
  if (!key || !patch || typeof patch !== 'object') return false;
  const prefs = loadPlayerPrefs();
  const id = watchPositionId(key);
  const current = prefs[id] || {};
  let audio = current.audio || null;
  let subtitle = current.subtitle || null;
  let changed = false;
  if (Object.prototype.hasOwnProperty.call(patch, 'audio')) {
    audio = cleanAudioPref(patch.audio);
    changed = true;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'subtitle')) {
    subtitle = cleanSubtitlePref(patch.subtitle);
    changed = true;
  }
  if (!changed) return false;
  if (!audio && !subtitle) {
    delete prefs[id];
  } else {
    prefs[id] = { at: Date.now(), ...(audio ? { audio } : {}), ...(subtitle ? { subtitle } : {}) };
  }
  writePlayerPrefs();
  return true;
}

/* ============================== Updates ============================== */

// The feed can be overridden for local update tests; normal builds use GitHub.
const UPDATE_FEED = process.env.DAVE_UPDATE_FEED || 'https://api.github.com/repos/balnaimi/DAVE/releases/latest';

let updateCheckPromise = null;
let updateDownloadPromise = null;
const updateState = {
  status: 'idle',        // idle | checking | up-to-date | available | downloading | downloaded | error
  latest: null,
  error: '',
  downloadError: '',
  download: null,
};

function parseVersion(value) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(String(value || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function isNewerVersion(latest, current) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

function normalizeUpdateRelease(release) {
  if (!release || typeof release !== 'object' || release.draft || release.prerelease) return null;
  const tag = String(release.tag_name || '').replace(/^v/i, '');
  const parts = parseVersion(tag);
  if (!parts) return null;
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const rawAsset = assets.find((a) => /^DAVE-.*-x86_64\.AppImage$/i.test(String((a && a.name) || '')));
  let asset = null;
  if (rawAsset) {
    const name = path.basename(String(rawAsset.name || ''));
    const url = String(rawAsset.browser_download_url || '');
    const digest = /^sha256:[0-9a-f]{64}$/i.test(String(rawAsset.digest || ''))
      ? String(rawAsset.digest).toLowerCase() : '';
    if (/^DAVE-.*-x86_64\.AppImage$/i.test(name) && /^https?:\/\//i.test(url)) {
      asset = {
        name,
        url,
        size: Number(rawAsset.size) || 0,
        digest,
      };
    }
  }
  return {
    version: parts.join('.'),
    tag: String(release.tag_name || ''),
    name: String(release.name || ''),
    htmlUrl: /^https?:\/\//i.test(String(release.html_url || '')) ? String(release.html_url) : '',
    publishedAt: String(release.published_at || ''),
    asset,
  };
}

function updateViewState() {
  const latest = updateState.latest;
  return {
    status: updateState.status,
    current: app.getVersion(),
    latest,
    available: Boolean(latest && isNewerVersion(latest.version, app.getVersion())),
    error: updateState.error,
    downloadError: updateState.downloadError,
    download: updateState.download,
  };
}

function pushUpdateState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update:state', updateViewState());
  }
}

function maybeStartStartupUpdateCheck() {
  if (startupUpdateDone) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (settings.updateCheck === false) {
    startupUpdateDone = true;
    return;
  }
  // With Tor on, wait for the tunnel before contacting GitHub. The renderer
  // also waits for this state before restoring tabs.
  if (settings.torEnabled && torState.state !== 'connected') return;
  startupUpdateDone = true;
  setTimeout(() => {
    if (settings.updateCheck === false) return;
    if (settings.torEnabled && torState.state !== 'connected') return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    checkForUpdates().catch(() => {});
  }, 2500);
}

function checkForUpdates(options = {}) {
  if (updateCheckPromise) return updateCheckPromise;
  if (['available', 'downloading', 'downloaded'].includes(updateState.status)) return Promise.resolve(updateViewState());
  if (torProxySwitching) {
    updateState.status = 'error';
    updateState.error = 'Tor is switching connections';
    pushUpdateState();
    return Promise.resolve(updateViewState());
  }
  updateState.status = 'checking';
  updateState.error = '';
  updateState.downloadError = '';
  pushUpdateState();

  const feed = options.feedUrl || UPDATE_FEED;
  updateCheckPromise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await net.fetch(feed, {
        headers: {
          'user-agent': 'DAVE',
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
        },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      const latest = normalizeUpdateRelease(data);
      if (!latest) throw new Error('Unsupported release data');
      updateState.latest = latest;
      updateState.status = isNewerVersion(latest.version, app.getVersion()) ? 'available' : 'up-to-date';
      updateState.error = '';
    } catch (e) {
      updateState.status = 'error';
      updateState.error = String((e && e.message) || e).slice(0, 240);
    } finally {
      clearTimeout(timer);
      updateCheckPromise = null;
      pushUpdateState();
    }
    return updateViewState();
  })();
  return updateCheckPromise;
}

function nextUpdatePath(dir, fileName) {
  const extension = path.extname(fileName);
  const stem = fileName.slice(0, fileName.length - extension.length);
  let index = 0;
  for (;;) {
    const candidate = path.join(dir, index === 0 ? fileName : `${stem} (${index})${extension}`);
    if (!fs.existsSync(candidate)) return candidate;
    index += 1;
  }
}

function downloadUpdate() {
  if (updateDownloadPromise) return updateDownloadPromise;
  if (updateState.status === 'downloading' || updateState.status === 'downloaded') {
    return Promise.resolve(updateViewState());
  }
  const latest = updateState.latest;
  if (!latest || !latest.asset || !isNewerVersion(latest.version, app.getVersion())) {
    return Promise.resolve(updateViewState());
  }
  if (torProxySwitching) {
    updateState.downloadError = 'Tor is switching connections';
    pushUpdateState();
    return Promise.resolve(updateViewState());
  }

  updateState.status = 'downloading';
  updateState.downloadError = '';
  updateState.download = {
    percent: 0,
    received: 0,
    total: latest.asset.size || 0,
  };
  pushUpdateState();

  updateDownloadPromise = (async () => {
    const asset = latest.asset;
    const dir = settings.outputDir;
    let tempPath = '';
    try {
      fs.mkdirSync(dir, { recursive: true });
      const finalPath = nextUpdatePath(dir, asset.name);
      tempPath = path.join(dir, `.dave-update-${process.pid}-${Date.now()}.part`);
      const response = await net.fetch(asset.url, {
        headers: {
          'user-agent': 'DAVE',
          accept: 'application/octet-stream',
          'accept-encoding': 'identity',
        },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const expectedSize = asset.size || Number(response.headers.get('content-length')) || 0;
      const hash = crypto.createHash('sha256');
      let received = 0;
      let lastPush = 0;
      const progress = new Transform({
        transform(chunk, _encoding, callback) {
          received += chunk.length;
          hash.update(chunk);
          const now = Date.now();
          if (now - lastPush >= 250) {
            lastPush = now;
            updateState.download = {
              percent: expectedSize ? Math.min(99.9, (received / expectedSize) * 100) : 0,
              received,
              total: expectedSize,
            };
            pushUpdateState();
          }
          callback(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), progress, fs.createWriteStream(tempPath));

      if (expectedSize && received !== expectedSize) throw new Error('Update size mismatch');
      if (asset.digest) {
        if (`sha256:${hash.digest('hex')}` !== asset.digest) throw new Error('Update checksum mismatch');
      }

      fs.renameSync(tempPath, finalPath);
      tempPath = '';
      try { fs.chmodSync(finalPath, 0o755); } catch { /* ignore */ }
      updateState.status = 'downloaded';
      updateState.download = {
        percent: 100,
        received,
        total: received,
        filename: path.basename(finalPath),
        path: finalPath,
      };
      updateState.downloadError = '';
    } catch (e) {
      try { if (tempPath) fs.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
      updateState.status = 'available';
      updateState.downloadError = String((e && e.message) || e).slice(0, 240);
      updateState.download = null;
    } finally {
      updateDownloadPromise = null;
      pushUpdateState();
    }
    return updateViewState();
  })();
  return updateDownloadPromise;
}

/* ============================== Link sniffing ============================== */

const SEGMENT_RE = /\.(ts|m4s|cmfv|cmfa|aac|mp2t)(\?|#|$)/i;
const FILE_RE = /\.(mp4|m4v|webm|mov|mkv|mp3|m4a|ogg|flac|opus)(\?|#|$)/i;

function headerOf(headers, name) {
  if (!headers) return '';
  const raw = headers[name] || headers[name.toLowerCase()];
  const v = Array.isArray(raw) ? raw[0] : raw;
  return v == null ? '' : String(v);
}

function pageInfoOf(details) {
  try {
    const wc = webContents.fromId(details.webContentsId);
    if (!wc) return { url: '', title: '' };
    return { url: wc.getURL(), title: wc.getTitle() };
  } catch { return { url: '', title: '' }; }
}

/** Rough domain comparison (eTLD+1) — enough to recognise same-site windows */
function registrable(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^www\./, '');
  if (!host) return '';
  if (publicSuffix && typeof publicSuffix.getDomain === 'function') {
    const domain = publicSuffix.getDomain(host);
    if (domain) return domain;
  }
  const parts = host.split('.');
  if (parts.length <= 2) return host;
  return parts.slice(-2).join('.');
}

function sameSite(a, b) {
  try {
    return registrable(new URL(a).hostname) === registrable(new URL(b).hostname);
  } catch { return false; }
}

/** Verification pages that must not be stopped by the playback guard */
function isVerificationUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (/(^|\.)challenges\.cloudflare\.com$/.test(host)) return true;
    if (host === 'cloudflare.com' || host.endsWith('.cloudflare.com')) {
      return u.pathname.includes('/cdn-cgi/challenge-platform');
    }
    if (/(^|\.)hcaptcha\.com$/.test(host) || /(^|\.)recaptcha\.net$/.test(host)) return true;
    if (/(^|\.)google\.com$/.test(host) || /(^|\.)gstatic\.com$/.test(host)) {
      return /^\/recaptcha(\/|$)/.test(u.pathname);
    }
    return false;
  } catch { return false; }
}

function safeHost(url) {
  try { return new URL(url).host.replace(/^www\./, ''); } catch { return ''; }
}

/** Hostname without www, used for comparisons and remembered-site lists */
function hostnameOf(url) {
  try { return new URL(url).hostname.replace(/^www\./i, '').toLowerCase(); } catch { return ''; }
}

/** Site key used by the playback guard. Keeps raw IP/localhost hosts intact. */
function siteKeyOf(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./i, '').toLowerCase();
    if (!host || host === 'localhost' || host.includes(':') || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || !host.includes('.')) return host;
    return registrable(host);
  } catch { return ''; }
}

function armMediaGuard(pageUrl, guest) {
  if (!/^https?:\/\//i.test(String(pageUrl || '')) || !guest) return;
  mediaGuards.set(guest, { active: true, pageUrl: String(pageUrl) });
}

function guardFor(guest) {
  return (guest && mediaGuards.get(guest)) || { active: false, pageUrl: '' };
}

function looksLikeVideo(kind, contentType, url) {
  if (kind === 'hls' || kind === 'dash' || kind === 'page') return true;
  if (kind !== 'file') return false;
  if (/^video\//i.test(contentType || '')) return true;
  return /\.(mp4|m4v|webm|mov|mkv)(\?|#|$)/i.test(url || '');
}

/** URL of the frame that initiated a request (falls back to the request referrer) */
function requestFrameUrl(details) {
  const candidates = [];
  try {
    if (details.frame && details.frame.url) candidates.push(details.frame.url);
  } catch { /* frame may be gone */ }
  if (details.referrer) candidates.push(String(details.referrer));
  return candidates.find((u) => /^https?:\/\//i.test(u)) || '';
}

/** Page-scoped comparison key for HLS playlists, ignoring auth-only query params */
function hlsStreamKey(url) {
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) {
      if (HLS_TOKEN_PARAMS.has(key.toLowerCase())) u.searchParams.delete(key);
    }
    u.hash = '';
    u.searchParams.sort();
    return `${u.protocol}//${u.host}${u.pathname}${u.search}`;
  } catch { return String(url || ''); }
}

function hlsMapKey(pageUrl, url) {
  return `${pageUrl || ''}\n${hlsStreamKey(url)}`;
}

/** Page-scoped identity of a quality playlist that survives per-request path tokens. */
function hlsVariantNameKey(pageUrl, url) {
  try {
    const u = new URL(url);
    const file = u.pathname.split('/').pop() || '';
    if (!/\.m3u8$/i.test(file)) return '';
    if (GENERIC_HLS_FILES.has(file.toLowerCase())) return '';
    return `${pageUrl || ''}\n${u.host.toLowerCase()}\n${file.toLowerCase()}`;
  } catch { return ''; }
}

/** Removes all HLS bookkeeping that points at a stream */
function forgetStreamKeys(id) {
  const item = streams.get(id);
  for (const [childUrl, masterId] of [...variantIndex.entries()]) {
    if (masterId === id) variantIndex.delete(childUrl);
  }
  for (const [key, masterId] of [...hlsVariantKey.entries()]) {
    if (masterId === id) hlsVariantKey.delete(key);
  }
  for (const [key, masterId] of [...hlsVariantName.entries()]) {
    if (masterId === id) hlsVariantName.delete(key);
  }
  for (const [key, streamId] of [...hlsByKey.entries()]) {
    if (streamId === id) hlsByKey.delete(key);
  }
  if (item && item.kind === 'hls') variantIndex.delete(item.url);
}

function rememberHlsStream(item) {
  if (!item || item.kind !== 'hls') return;
  const mapKey = hlsMapKey(item.pageUrl, item.url);
  const current = hlsByKey.get(mapKey);
  if (!current || !streams.has(current)) hlsByKey.set(mapKey, item.id);
  if (item.hidden && item.parentId) hlsVariantKey.set(mapKey, item.parentId);
}

function classify(details) {
  const url = details.url || '';
  if (!/^https?:/i.test(url)) return null;
  const ct = headerOf(details.responseHeaders, 'content-type').toLowerCase();

  if (/mpegts|mp2t/i.test(ct) || SEGMENT_RE.test(url)) {
    stats.segments += 1;
    return { segment: true };
  }

  if (/mpegurl/i.test(ct) || /\.m3u8(\?|#|$)/i.test(url)) return { kind: 'hls', ct };
  if (/dash\+xml/i.test(ct) || /\.mpd(\?|#|$)/i.test(url)) return { kind: 'dash', ct };
  if (/^(video|audio)\//.test(ct) || (/^application\/(octet-stream|x-mpegurl)/.test(ct) && FILE_RE.test(url))) {
    return { kind: 'file', ct };
  }
  if (FILE_RE.test(url) && ['media', 'xhr', 'other', 'object'].includes(details.resourceType)) {
    return { kind: 'file', ct };
  }
  return null;
}

function addStream(details) {
  if (!settings.autoSniff) return;
  const info = classify(details);
  if (!info) return;
  if (info.segment) {
    mainWindow?.webContents.send('sniffer:stats', { segments: stats.segments });
    return;
  }

  const url = details.url;
  const page = pageInfoOf(details);
  if (looksLikeVideo(info.kind, info.ct, url)) {
    let guest = null;
    try { guest = webContents.fromId(details.webContentsId); } catch { /* ignore */ }
    armMediaGuard(page.url, guest);
  }
  const id = crypto.createHash('sha1').update(url).digest('hex').slice(0, 12);

  const known = streams.get(id);
  if (known) {
    known.at = Date.now();          // re-detected: refresh ordering
    known.pageUrl = page.url || known.pageUrl;
    mainWindow?.webContents.send('stream:seen', id);
    return;
  }

  const size = Number(headerOf(details.responseHeaders, 'content-length')) || 0;
  const frameUrl = requestFrameUrl(details);
  const host = safeHost(url);
  const sourceHost = safeHost(frameUrl);
  const pageHost = safeHost(page.url);
  const hostLabel = sourceHost && pageHost && sourceHost !== pageHost ? sourceHost : '';

  let refreshOld = null;
  if (info.kind === 'hls') {
    const mapKey = hlsMapKey(page.url, url);
    const priorId = hlsByKey.get(mapKey);
    if (priorId && streams.has(priorId)) {
      // Same playlist with refreshed auth parameters: keep one card but use the
      // newer URL, because signed links can expire while the old one is open.
      const prior = streams.get(priorId);
      if (prior.hidden) return;
      if (prior.url === url) {
        prior.at = Date.now();
        mainWindow?.webContents.send('stream:seen', priorId);
        return;
      }
      refreshOld = prior;
    } else if (priorId) hlsByKey.delete(mapKey);
  }

  const exactMaster = variantIndex.get(url);
  const normalizedMaster = info.kind === 'hls' ? hlsVariantKey.get(hlsMapKey(page.url, url)) : '';
  const nameKey = info.kind === 'hls' ? hlsVariantNameKey(page.url, url) : '';
  const namedMaster = nameKey ? hlsVariantName.get(nameKey) : '';
  const masterId = [exactMaster, normalizedMaster, namedMaster].find((mid) => mid && streams.has(mid)) || '';
  const item = {
    id,
    url,
    kind: info.kind,
    contentType: info.ct,
    size,
    host,
    hostLabel,
    frameUrl,
    pageUrl: page.url,
    pageTitle: page.title,
    at: Date.now(),
    variants: 0,
    parentId: masterId || null,
    hidden: Boolean(masterId),
  };

  // Page-level extraction already represents this page's video. Same-host audio
  // files are normally interface sounds; keep them out of the list.
  if (!item.hidden && item.kind === 'file' && /^audio\//i.test(item.contentType || '')) {
    for (const s of streams.values()) {
      if (s.kind === 'page' && !s.hidden && s.pageUrl === item.pageUrl && s.host === item.host) {
        item.hidden = true;
        item.parentId = s.id;
        break;
      }
    }
  }

  streams.set(id, item);
  if (item.kind === 'hls') {
    const mapKey = hlsMapKey(item.pageUrl, item.url);
    hlsByKey.set(mapKey, id);
    if (item.hidden && item.parentId) hlsVariantKey.set(mapKey, item.parentId);
  }
  if (streams.size > MAX_STREAMS) {
    const oldest = [...streams.values()].sort((a, b) => a.at - b.at)[0];
    if (oldest && oldest.id !== id) {
      forgetStreamKeys(oldest.id);
      streams.delete(oldest.id);
    }
  }
  archiveStream(item);
  mainWindow?.webContents.send('stream:found', item);
  if (refreshOld && !item.hidden) {
    const hiddenIds = [];
    refreshOld.hidden = true;
    refreshOld.parentId = item.id;
    hiddenIds.push(refreshOld.id);
    for (const child of streams.values()) {
      if (child.id === item.id || child.parentId !== refreshOld.id || child.hidden) continue;
      child.hidden = true;
      child.parentId = item.id;
      hiddenIds.push(child.id);
    }
    mainWindow?.webContents.send('stream:update', { id: item.id, hiddenIds });
  }
  if (item.kind === 'hls') setTimeout(() => { inspectPlaylist(item).catch(() => {}); }, 80);
}

/* ------------------------------ Quality manifest parsing ------------------------------ */

function parseVariantUrls(text, baseUrl) {
  const urls = [];
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim().startsWith('#EXT-X-STREAM-INF')) continue;
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j].trim();
      if (!next) continue;
      if (next.startsWith('#')) continue;
      try { urls.push(new URL(next, baseUrl).href); } catch { /* ignore */ }
      break;
    }
  }
  return urls;
}

/** Alternate audio/subtitle playlists referenced by a master manifest */
function parseMediaUrls(text, baseUrl) {
  const urls = [];
  for (const line of String(text).split(/\r?\n/)) {
    const value = line.trim();
    if (!value.startsWith('#EXT-X-MEDIA')) continue;
    const match = /\bURI="([^"]+)"/.exec(value);
    if (!match) continue;
    try { urls.push(new URL(match[1], baseUrl).href); } catch { /* ignore */ }
  }
  return urls;
}

async function fetchPlaylistText(url, referer) {
  if (torProxySwitching) return '';
  const browsing = session.fromPartition(PARTITION);
  const ses = proxySession || browsing;
  let cookie = '';
  try {
    const jar = await browsing.cookies.get({ url });
    if (jar.length) cookie = jar.map((c) => `${c.name}=${c.value}`).join('; ');
  } catch { /* ignore */ }

  const base = new Headers({ accept: '*/*' });
  if (cookie) base.set('cookie', cookie);
  const browserUA = (() => {
    try { return browsing.getUserAgent(); } catch { return ''; }
  })();
  const profiles = mediaHeaderProfiles(base, referer, browserUA);
  const cacheKey = mediaProfileCacheKey(url, referer, browserUA);

  for (const item of orderMediaProfiles(cacheKey, profiles)) {
    const headers = item.headers;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await ses.fetch(url, { headers, redirect: 'follow', signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        rememberMediaProfile(cacheKey, item.index);
        const text = await res.text();
        return text.length > 400000 ? text.slice(0, 400000) : text;
      }
      if (process.env.BV_DEBUG === '1') console.log('PLAYLIST_STATUS', res.status, url.slice(0, 90));
      if (![401, 403, 410].includes(res.status) && res.status < 500) return '';
    } catch {
      if (process.env.BV_DEBUG === '1') console.log('PLAYLIST_FETCH_FAIL', url.slice(0, 90));
    }
  }
  return '';
}

/**
 * Builds request profiles that mimic the page player's own media requests.
 * Signed URLs can be bound to the browser User-Agent, so try that identity
 * first. Keep a plain Chrome identity as a fallback for CDNs that reject an
 * Electron/DAVE user agent.
 */
function mediaHeaderProfiles(baseHeaders, referer, browserUA) {
  const base = new Headers(baseHeaders);
  base.delete('user-agent');
  const identities = [];
  const primary = String(browserUA || '').trim();
  if (primary) identities.push(primary);
  if (!identities.includes(CHROME_UA)) identities.push(CHROME_UA);

  const profiles = [];
  for (const userAgent of identities) {
    const headers = new Headers(base);
    headers.set('user-agent', userAgent);
    if (referer) {
      const full = new Headers(headers);
      full.set('referer', referer);
      try { full.set('origin', new URL(referer).origin); } catch { /* ignore */ }
      profiles.push(full);

      const refOnly = new Headers(headers);
      refOnly.set('referer', referer);
      profiles.push(refOnly);
    }
    profiles.push(headers);
  }
  return profiles;
}

function mediaProfileCacheKey(url, referer, browserUA) {
  try {
    return `${new URL(url).origin}\n${String(referer || '')}\n${String(browserUA || '')}`;
  } catch {
    return '';
  }
}

function orderMediaProfiles(cacheKey, profiles) {
  const items = profiles.map((headers, index) => ({ headers, index }));
  const cached = cacheKey ? mediaProfileCache.get(cacheKey) : undefined;
  if (Number.isInteger(cached)) {
    const at = items.findIndex((item) => item.index === cached);
    if (at > 0) items.unshift(items.splice(at, 1)[0]);
  }
  return items;
}

function rememberMediaProfile(cacheKey, index) {
  if (!cacheKey || !Number.isInteger(index)) return;
  if (mediaProfileCache.has(cacheKey)) mediaProfileCache.delete(cacheKey);
  mediaProfileCache.set(cacheKey, index);
  while (mediaProfileCache.size > MEDIA_PROFILE_CACHE_MAX) {
    mediaProfileCache.delete(mediaProfileCache.keys().next().value);
  }
}

/** Detects whether a URL is a quality manifest and hides its child variants */
async function inspectPlaylist(item) {
  if (!item || item.hidden || item.kind !== 'hls' || item.variants) return;
  const text = await fetchPlaylistText(item.url, item.frameUrl || item.pageUrl);
  if (!text.includes('#EXT-X-STREAM-INF')) return;

  const variantUrls = parseVariantUrls(text, item.url).filter((u) => u !== item.url);
  if (!variantUrls.length) return;
  const mediaUrls = parseMediaUrls(text, item.url).filter((u) => u !== item.url);
  const variantSet = new Set(variantUrls);
  const childUrls = new Set([...variantUrls, ...mediaUrls]);
  item.variants = variantUrls.length;

  const hiddenIds = [];
  const hiddenSet = new Set();
  const masterKey = hlsMapKey(item.pageUrl, item.url);
  const variantNames = new Set();

  for (const childUrl of childUrls) {
    const childKey = hlsMapKey(item.pageUrl, childUrl);
    if (childKey === masterKey) continue;
    const childId = crypto.createHash('sha1').update(childUrl).digest('hex').slice(0, 12);
    variantIndex.set(childUrl, item.id);
    hlsVariantKey.set(childKey, item.id);
    if (variantSet.has(childUrl)) {
      const nameKey = hlsVariantNameKey(item.pageUrl, childUrl);
      if (nameKey) {
        hlsVariantName.set(nameKey, item.id);
        variantNames.add(nameKey);
      }
    }

    const candidates = new Set([childId]);
    const indexedId = hlsByKey.get(childKey);
    if (indexedId) candidates.add(indexedId);
    for (const candidateId of candidates) {
      const child = streams.get(candidateId);
      if (child && child.id !== item.id && !child.hidden) {
        child.hidden = true;
        child.parentId = item.id;
        if (!hiddenSet.has(child.id)) {
          hiddenSet.add(child.id);
          hiddenIds.push(child.id);
        }
      }
    }
  }

  // The site may request quality playlists with one-time path tokens before it
  // requests the master. Match those existing cards by host and file name.
  if (variantNames.size) {
    for (const child of streams.values()) {
      if (child.id === item.id || child.kind !== 'hls' || child.hidden) continue;
      if (child.pageUrl !== item.pageUrl) continue;
      if (!variantNames.has(hlsVariantNameKey(item.pageUrl, child.url))) continue;
      child.hidden = true;
      child.parentId = item.id;
      if (!hiddenSet.has(child.id)) {
        hiddenSet.add(child.id);
        hiddenIds.push(child.id);
      }
    }
  }

  mainWindow?.webContents.send('stream:update', { id: item.id, variants: item.variants, hiddenIds });
}

/* ============================== Ad blocking ============================== */

const adblockState = { engine: null, enabled: true, blocked: 0, reason: '' };
let cosmeticCss = '';

const AD_TYPE_MAP = {
  mainFrame: 'main_frame',
  subFrame: 'sub_frame',
  stylesheet: 'stylesheet',
  script: 'script',
  image: 'image',
  font: 'font',
  object: 'object',
  xhr: 'xmlhttprequest',
  ping: 'ping',
  cspReport: 'csp_report',
  media: 'media',
  webSocket: 'websocket',
  other: 'other',
};

// Never block video/audio links — that is the app's core purpose
const NEVER_BLOCK_RE = /\.(m3u8|mpd|mp4|m4v|webm|mov|m4s|ts|m4a|mp3|aac|flac|ogg|vtt|srt)(\?|#|$)/i;

// Never block human-verification infrastructure: blocking it makes sites reject the browser
const CHALLENGE_ALLOW_RE = /(^|\.)(challenges\.cloudflare\.com|cloudflare\.com\/cdn-cgi\/challenge-platform|hcaptcha\.com|recaptcha\.net|google\.com\/recaptcha|turnstile)/i;

/** Remember an ad host that tried to open a popup or redirect during video playback */
function learnBlockedHost(url, currentUrl) {
  if (!/^https?:\/\//i.test(String(url || ''))) return false;
  if (isVerificationUrl(url)) return false;
  const host = hostnameOf(url);
  if (!host || host === 'localhost' || host.includes(':') || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) return false;
  if (currentUrl && sameSite(currentUrl, url)) return false;
  if (!Array.isArray(settings.blockedHosts)) settings.blockedHosts = [];
  if (settings.blockedHosts.includes(host)) return false;
  settings.blockedHosts.push(host);
  if (settings.blockedHosts.length > MAX_BLOCKED_HOSTS) {
    settings.blockedHosts.splice(0, settings.blockedHosts.length - MAX_BLOCKED_HOSTS);
  }
  saveSettings();
  if (process.env.BV_DEBUG === '1') console.log('PROTECTION_LEARN', host);
  return true;
}

/**
 * Decides whether a page-initiated main-frame navigation should be stopped.
 * Pure form used by both navigation handlers and the audit.
 */
function navigationBlockReason(targetUrl, currentUrl, options = {}) {
  if (!/^https?:\/\//i.test(String(targetUrl || ''))) return '';
  if (isVerificationUrl(targetUrl)) return '';
  if (options.bypass) return '';
  const targetHost = hostnameOf(targetUrl);
  if (!targetHost) return '';
  const currentSite = siteKeyOf(currentUrl);
  const targetSite = siteKeyOf(targetUrl);
  if (currentSite && targetSite && currentSite === targetSite) return '';
  if (Array.isArray(options.learnedHosts) && options.learnedHosts.includes(targetHost)) return 'learned';
  if (options.guardActive && currentSite && targetSite) return 'guard';
  return '';
}

/** Count a blocked popup/navigation and show one actionable toast per host per page */
function notifyProtection(kind, url, from, options = {}) {
  if (!/^https?:\/\//i.test(String(url || ''))) return;
  if (kind === 'popup') popupsBlocked += 1;
  else redirectsBlocked += 1;
  if (options.learn) learnBlockedHost(url, from);
  if (process.env.BV_DEBUG === '1') {
    console.log('PROTECTION_BLOCK', JSON.stringify({ kind, url: String(url).slice(0, 140), from: String(from || '').slice(0, 90) }));
  }
  const host = hostnameOf(url);
  if (host && !notifiedProtectionHosts.has(host)) {
    notifiedProtectionHosts.add(host);
    mainWindow?.webContents.send('protection:blocked', {
      kind,
      url,
      host,
      from: from || '',
      total: adblockState.blocked + popupsBlocked + redirectsBlocked,
    });
  }
  pushAdblockStats();
}

function pushAdblockStats() {
  mainWindow?.webContents.send('adblock:stats', {
    enabled: adblockState.enabled,
    blocked: adblockState.blocked,
    popups: popupsBlocked,
    redirects: redirectsBlocked,
    available: Boolean(adblockState.engine),
  });
}

function loadAdblockEngine() {
  try {
    const { FiltersEngine } = require('@ghostery/adblocker');
    const parts = [];
    for (const file of ['easylist.txt', 'easyprivacy.txt']) {
      try { parts.push(fs.readFileSync(path.join(FILTERS_DIR, file), 'utf8')); } catch { /* skip */ }
    }
    try { cosmeticCss = fs.readFileSync(path.join(FILTERS_DIR, 'cosmetic.css'), 'utf8'); } catch { /* skip */ }
    if (!parts.length) { adblockState.reason = 'No filter lists'; return; }
    adblockState.engine = FiltersEngine.parse(parts.join('\n'));
  } catch (e) {
    adblockState.reason = String(e && e.message || e);
  }
}

function attachAdblock(ses) {
  let makeRequest = null;
  try { ({ makeRequest } = require('@ghostery/adblocker')); } catch { /* unavailable */ }

  ses.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => {
    if (torProxySwitching) return callback({ cancel: true });
    if (!makeRequest || !adblockState.enabled || !adblockState.engine) return callback({});
    // Not from a page (main-process/proxy request) → never block
    if (details.webContentsId == null) return callback({});
    if (details.resourceType === 'media' || NEVER_BLOCK_RE.test(details.url)) return callback({});
    if (CHALLENGE_ALLOW_RE.test(details.url)) return callback({});

    let block = false;
    try {
      const res = adblockState.engine.match(makeRequest({
        url: details.url,
        type: AD_TYPE_MAP[details.resourceType] || 'other',
        sourceUrl: details.referrer || '',
      }));
      block = Boolean(res && res.match);
    } catch { /* never break browsing on matcher errors */ }

    if (!block) return callback({});
    if (process.env.BV_DEBUG === '1') {
      console.log('ADBLOCK_BLOCK', JSON.stringify({ url: details.url.slice(0, 120), type: details.resourceType, wc: details.webContentsId, ref: String(details.referrer || '').slice(0, 60) }));
    }
    adblockState.blocked += 1;
    logPlayer(`ADBLOCK_BLOCK ${String(details.url).slice(0, 200)}`);
    if (adblockState.blocked <= 3 || adblockState.blocked % 10 === 0) pushAdblockStats();
    return callback({ cancel: true });
  });

  // Load the engine after the UI is up (parsing ~3.5MB takes fractions of a second)
  setTimeout(() => {
    loadAdblockEngine();
    pushAdblockStats();
  }, 250);
}

const LOG_FILE = () => path.join(app.getPath('userData'), 'player.log');

function logPlayer(line) {
  try {
    const file = LOG_FILE();
    if (fs.existsSync(file) && fs.statSync(file).size > 300000) fs.writeFileSync(file, '');
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch { /* ignore */ }
}

// Fully separate session for media requests: no ad blocking, no link sniffing,
// so neither interferes with video playback.
let proxySession = null;

function protocolJson(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function attachMediaProxy(ses) {
  proxySession = session.fromPartition('bv-proxy');
  proxySession.setUserAgent(CHROME_UA);
  installTorRequestGuard(proxySession);

  ses.protocol.handle(MEDIA_SCHEME, async (request) => {
    let url;
    try { url = new URL(request.url); } catch { return new Response('bad request', { status: 400 }); }

    if (url.searchParams.get('t') !== MEDIA_TOKEN) return new Response('forbidden', { status: 403 });

    // Diagnostic channel from the player page (no IPC)
    if (url.host === 'log') {
      logPlayer('PLAYER ' + String(url.searchParams.get('e') || '').slice(0, 800));
      return new Response('ok');
    }

    // Clean-player metadata: saved position and subtitles discovered on the page
    if (url.host === 'meta') {
      const key = url.searchParams.get('key') || '';
      const page = url.searchParams.get('page') || '';
      return protocolJson({
        position: getWatchPosition(key),
        subtitles: subtitlesForPage(page),
        playbackRate: settings.playbackRate,
        preferences: getPlayerPrefs(key),
      });
    }

    // Per-video audio/subtitle choices from the clean player
    if (url.host === 'prefs') {
      if (request.method !== 'POST') return protocolJson({ ok: false }, 405);
      let body = null;
      try { body = await request.json(); } catch { /* invalid body */ }
      if (!body || typeof body !== 'object') return protocolJson({ ok: false }, 400);
      const key = String(body.key || '');
      if (!key) return protocolJson({ ok: false }, 400);
      const patch = {};
      if (Object.prototype.hasOwnProperty.call(body, 'audio')) patch.audio = body.audio;
      if (Object.prototype.hasOwnProperty.call(body, 'subtitle')) patch.subtitle = body.subtitle;
      const ok = setPlayerPrefs(key, patch);
      return protocolJson({ ok }, ok ? 200 : 400);
    }

    // Playback speed chosen in the clean player
    if (url.host === 'rate') {
      const rate = Number(url.searchParams.get('v'));
      if (!PLAYBACK_RATES.includes(rate)) return protocolJson({ ok: false }, 400);
      settings.playbackRate = rate;
      saveSettings();
      return protocolJson({ ok: true, playbackRate: rate });
    }

    // Ask the browser window to reload the source page so the site generates
    // a fresh signed link, then resume the clean player at the saved position.
    if (url.host === 'refresh') {
      const page = String(url.searchParams.get('page') || '');
      if (!/^https?:\/\//i.test(page) || page.length > 8192) return protocolJson({ ok: false }, 400);
      if (!mainWindow || mainWindow.isDestroyed()) return protocolJson({ ok: false }, 503);
      const payload = {
        page,
        key: String(url.searchParams.get('key') || ''),
        title: String(url.searchParams.get('title') || ''),
        src: String(url.searchParams.get('src') || ''),
        ref: String(url.searchParams.get('ref') || ''),
        type: String(url.searchParams.get('type') || ''),
        position: Number(url.searchParams.get('position')) || 0,
      };
      mainWindow.webContents.send('player:refresh', payload);
      logPlayer(`REFRESH_REQUEST page=${safeHost(page)} type=${payload.type}`);
      return protocolJson({ ok: true });
    }

    // Playback progress written by the clean player
    if (url.host === 'position') {
      const key = url.searchParams.get('key') || '';
      if (!key) return protocolJson({ ok: false }, 400);
      if (url.searchParams.get('clear') === '1') {
        clearWatchPosition(key);
        return protocolJson({ ok: true });
      }
      const time = Number(url.searchParams.get('p'));
      const duration = Number(url.searchParams.get('d'));
      const meta = {
        page: url.searchParams.get('page') || '',
        title: url.searchParams.get('title') || '',
        src: url.searchParams.get('src') || '',
        ref: url.searchParams.get('ref') || '',
        type: url.searchParams.get('type') || '',
      };
      const ok = setWatchPosition(key, time, duration, meta);
      return protocolJson({ ok }, ok ? 200 : 400);
    }

    const target = url.searchParams.get('u');
    if (!target) return new Response('missing url', { status: 400 });
    if (torProxySwitching) return new Response('Tor is switching connections', { status: 503 });

    const referer = url.searchParams.get('r') || '';

    const baseHeaders = new Headers();
    for (const [key, value] of request.headers) {
      if (/^(host|origin|referer|sec-fetch-.*|cookie|user-agent)$/i.test(key)) continue;
      baseHeaders.set(key, value);
    }

    // Browsing-session cookies are copied manually because the request comes from an isolated session
    try {
      const jar = await ses.cookies.get({ url: target });
      const cookie = jar
        .filter((c) => !c.session || true)
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');
      if (cookie) baseHeaders.set('cookie', cookie);
    } catch { /* ignore */ }

    // Some CDNs break with Origin/Referer, and some signed links require the
    // page player's own identity. Try the browser UA first, then Chrome.
    const browserUA = String(request.headers.get('user-agent') || '').trim()
      || (() => { try { return ses.getUserAgent(); } catch { return ''; } })();
    const profiles = mediaHeaderProfiles(baseHeaders, referer, browserUA);
    const cacheKey = mediaProfileCacheKey(target, referer, browserUA);
    const orderedProfiles = orderMediaProfiles(cacheKey, profiles);

    let lastError = null;
    let lastResponse = null;

    for (let i = 0; i < orderedProfiles.length; i += 1) {
      const { headers, index } = orderedProfiles[i];
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 25000);
      const init = {
        method: request.method,
        headers,
        redirect: 'follow',
        signal: controller.signal,
      };
      if (request.method !== 'GET' && request.method !== 'HEAD' && request.body) {
        init.body = request.body;
        init.duplex = 'half';
      }

      try {
        const upstream = await proxySession.fetch(target, init);
        clearTimeout(timer);

        const retriable = upstream.status === 401 || upstream.status === 403 || upstream.status >= 500;
        if (retriable && i < orderedProfiles.length - 1) {
          lastResponse = upstream;
          let hostPath = target;
          try { const t = new URL(target); hostPath = t.host + t.pathname; } catch { /* ignore */ }
          logPlayer(`PROXY_STATUS profile=${index} status=${upstream.status} url=${hostPath}`);
          continue; // try the lighter profile
        }

        if (upstream.ok) rememberMediaProfile(cacheKey, index);
        if (process.env.BV_DEBUG === '1' && index > 0) console.log('PROXY_PROFILE', index, upstream.status, target.slice(0, 70));

        const outHeaders = new Headers();
        for (const [key, value] of upstream.headers) outHeaders.set(key, value);
        if (!outHeaders.has('accept-ranges')) outHeaders.set('accept-ranges', 'bytes');
        return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
      } catch (e) {
        clearTimeout(timer);
        lastError = e;
        let hostPath = target;
        try { const t = new URL(target); hostPath = t.host + t.pathname; } catch { /* ignore */ }
        logPlayer(`PROXY_FAIL profile=${index} url=${hostPath} err=${String(e && e.message)}`);
        if (process.env.BV_DEBUG === '1') console.log('PROXY_FAIL', i, String(e && e.message), target.slice(0, 70));
      }
    }

    if (lastResponse) return lastResponse;
    logPlayer(`PROXY_GIVEUP err=${String(lastError && lastError.message)}`);
    return new Response('upstream error: ' + (lastError && lastError.message), { status: 502 });
  });
}

function archiveStream(item) {
  const key = item.pageUrl || '';
  if (!key) return;
  if (!pageArchive.has(key)) pageArchive.set(key, new Map());
  const bucket = pageArchive.get(key);
  bucket.set(item.id, item);
  if (bucket.size > 120) {
    const oldest = [...bucket.values()].sort((a, b) => a.at - b.at)[0];
    if (oldest) bucket.delete(oldest.id);
  }
  if (pageArchive.size > 30) {
    const oldestKey = pageArchive.keys().next().value;
    pageArchive.delete(oldestKey);
  }
}

/** Reshows links of a page discovered earlier (after refresh or back) */
function restoreStreams(pageUrl) {
  const bucket = pageArchive.get(pageUrl);
  if (!bucket) return 0;
  let added = 0;
  for (const item of bucket.values()) {
    if (streams.has(item.id)) continue;
    streams.set(item.id, item);
    rememberHlsStream(item);
    mainWindow?.webContents.send('stream:found', item);
    added += 1;
  }
  return added;
}

/* ------------------------------ Page-level extraction ------------------------------ */

function isExtractablePage(url) {
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !MEDIA_PAGE_RE.test(u.pathname);
  } catch { return false; }
}

function findPageCard(pageUrl) {
  for (const s of streams.values()) {
    if (s.kind === 'page' && s.pageUrl === pageUrl) return s;
  }
  return null;
}

/** True when the current page already has a directly sniffable video stream */
function hasUsableVideoStream(pageUrl) {
  for (const s of streams.values()) {
    if (s.hidden || s.pageUrl !== pageUrl || s.kind === 'page') continue;
    if (s.kind === 'hls') return true;
    if (s.kind === 'dash') continue; // the clean player and fallback still need a usable source
    if (s.kind === 'file') {
      if (/^video\//i.test(s.contentType || '')) return true;
      if (/\.(mp4|m4v|webm|mov|mkv)(\?|#|$)/i.test(s.url)) return true;
    }
  }
  return false;
}

async function guestHasVideoElement(guest) {
  try {
    return await guest.executeJavaScript("Boolean(document.querySelector('video'))");
  } catch { return false; }
}

function addPageExtractionStream(pageUrl, pageTitle, summary, guest) {
  const hasVideo = (summary.formats || []).some((f) => f.height > 0);
  if (hasVideo) armMediaGuard(pageUrl, guest);
  const id = crypto.createHash('sha1').update(`page:${pageUrl}`).digest('hex').slice(0, 12);
  if (streams.has(id)) return;

  const item = {
    id,
    url: pageUrl,
    kind: 'page',
    contentType: 'text/html',
    size: 0,
    host: safeHost(pageUrl),
    hostLabel: '',
    frameUrl: pageUrl,
    pageUrl,
    pageTitle: summary.title || pageTitle || '',
    at: Date.now(),
    variants: 0,
    parentId: null,
    hidden: false,
    pageFormats: {
      ...summary,
      title: summary.title || pageTitle || '',
    },
  };

  streams.set(id, item);
  if (streams.size > MAX_STREAMS) {
    const oldest = [...streams.values()]
      .filter((s) => s.id !== id)
      .sort((a, b) => a.at - b.at)[0];
    if (oldest) {
      forgetStreamKeys(oldest.id);
      streams.delete(oldest.id);
    }
  }
  archiveStream(item);
  mainWindow?.webContents.send('stream:found', item);

  // Interface sounds from the page's own host are not video links. Hide them now
  // that the authoritative page-level formats are available.
  if (!hasVideo) return;
  const pageHost = safeHost(pageUrl);
  const hiddenIds = [];
  for (const s of streams.values()) {
    if (s.id === id || s.hidden || s.pageUrl !== pageUrl) continue;
    if (s.kind !== 'file' || s.host !== pageHost) continue;
    if (!/^audio\//i.test(s.contentType || '')) continue;
    s.hidden = true;
    s.parentId = id;
    hiddenIds.push(s.id);
  }
  if (hiddenIds.length) {
    mainWindow?.webContents.send('stream:update', { id, variants: item.variants, hiddenIds });
  }
}

async function runPageExtraction(pageUrl, pageTitle, guest, seq) {
  if (!isExtractablePage(pageUrl) || findPageCard(pageUrl)) return;
  if (pageExtraction.running.has(pageUrl)) return;
  pageExtraction.running.add(pageUrl);
  try {
    const cached = pageExtraction.cache.get(pageUrl);
    let summary = cached && Date.now() - cached.at < PAGE_EXTRACT_CACHE_MS ? cached.summary : null;
    if (!summary) {
      const info = await runYtDlpJson(pageUrl, '');
      summary = summarizeFormats(info);
      pageExtraction.cache.set(pageUrl, { at: Date.now(), summary });
      while (pageExtraction.cache.size > 20) {
        pageExtraction.cache.delete(pageExtraction.cache.keys().next().value);
      }
    }
    rememberPageSubtitles(pageUrl, summary && summary.subtitles);
    if (!summary || (!(summary.formats || []).length && !summary.direct)) return;
    if (findPageCard(pageUrl)) return;
    // The page may have changed while yt-dlp was working. Do not add a card or
    // arm the navigation guard for a page the user already left.
    if (guest && (guest.isDestroyed() || guest.getURL() !== pageUrl
      || (seq !== undefined && pageExtraction.sequence.get(guest.id) !== seq))) return;
    addPageExtractionStream(pageUrl, pageTitle, summary, guest);
    if (process.env.BV_DEBUG === '1') {
      console.log('PAGE_EXTRACT_OK', pageUrl.slice(0, 90), 'formats=', (summary.formats || []).length);
    }
  } catch (e) {
    if (process.env.BV_DEBUG === '1') {
      console.log('PAGE_EXTRACT_FAIL', pageUrl.slice(0, 90), String((e && e.message) || e).slice(0, 220));
    }
  } finally {
    pageExtraction.running.delete(pageUrl);
  }
}

/**
 * Waits for the page's video element, then adds a page-level stream card.
 * Runs only when no directly sniffable video is present.
 */
function schedulePageExtraction(guest) {
  if (!guest || guest.isDestroyed() || !settings.autoSniff) return;
  const key = guest.id;
  const previous = pageExtraction.timers.get(key);
  if (previous) clearTimeout(previous);
  const seq = (pageExtraction.sequence.get(key) || 0) + 1;
  pageExtraction.sequence.set(key, seq);
  let polls = 0;

  const tick = async () => {
    if (guest.isDestroyed() || pageExtraction.sequence.get(key) !== seq) return;
    if (!settings.autoSniff) return;
    let url = '';
    try { url = guest.getURL(); } catch { return; }
    if (!isExtractablePage(url)) return;
    if (findPageCard(url) || hasUsableVideoStream(url)) return;

    const hasVideo = await guestHasVideoElement(guest);
    if (guest.isDestroyed() || pageExtraction.sequence.get(key) !== seq) return;
    if (!hasVideo) {
      polls += 1;
      if (polls <= PAGE_EXTRACT_MAX_POLLS) {
        pageExtraction.timers.set(key, setTimeout(tick, PAGE_EXTRACT_POLL_MS));
      }
      return;
    }
    pageExtraction.timers.delete(key);
    let title = '';
    try { title = guest.getTitle(); } catch { /* ignore */ }
    runPageExtraction(url, title, guest, seq);
  };

  pageExtraction.timers.set(key, setTimeout(tick, PAGE_EXTRACT_DELAY));
}

/** Resolves whether a fullscreen request may be granted. */
function isFullscreenAllowed(requestingUrl, webContentsType = '') {
  // Tabs are regular websites in a webview; fullscreen is a normal browser
  // feature there (for example a site's own video control). DAVE's main UI is
  // a window page and is not granted fullscreen.
  if (webContentsType === 'webview') return true;
  if (isCleanPlayerPage(requestingUrl)) return true;
  try {
    const protocol = new URL(String(requestingUrl || '')).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch { return false; }
}

/** True only for DAVE's own clean player file page. */
function isCleanPlayerPage(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'file:' && path.resolve(decodeURIComponent(u.pathname)) === path.join(UI_DIR, 'player.html');
  } catch { return false; }
}

// Browser language is set in AppRun via LANGUAGE=ar:en (gives navigator.languages = ["ar","en"])
function attachSniffer() {
  const ses = session.fromPartition(PARTITION);
  installTorRequestGuard(session.defaultSession);

  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (permission === 'fullscreen') {
      const requestingUrl = (details && details.requestingUrl) || (wc && wc.getURL()) || '';
      const type = wc && typeof wc.getType === 'function' ? wc.getType() : '';
      callback(isFullscreenAllowed(requestingUrl, type));
      return;
    }
    callback(false);
  });

  ses.webRequest.onHeadersReceived({ urls: ['*://*/*'] }, (details, callback) => {
    callback({ responseHeaders: details.responseHeaders });
    try { rememberSubtitleFromDetails(details); } catch { /* ignore */ }
    try { addStream(details); } catch { /* ignore */ }
  });

  attachAdblock(ses);
  attachMediaProxy(ses);

  // Player audio/video recordings arrive as page downloads
  ses.on('will-download', (event, item) => {
    const name = item.getFilename() || '';
    if (!name.startsWith('bv-rec-')) return;
    const isVideo = /^bv-rec-video/.test(name);
    const fmt = recordOutputFormat();
    try { fs.mkdirSync(settings.outputDir, { recursive: true }); } catch { /* ignore */ }

    // Final format is reserved now; the raw download (MediaRecorder WebM) goes to a temp file when converting
    const finalPath = nextMediaPath(settings.outputDir, isVideo ? 'video' : 'audio', fmt);
    const tempPath = fmt === 'webm' ? finalPath : finalPath + '.src.webm';
    item.setSavePath(tempPath);

    item.once('done', (_e, state) => {
      if (state !== 'completed') {
        mainWindow?.webContents.send('record:done', { error: state });
        return;
      }
      const ffmpegBin = FFMPEG_DIR ? path.join(FFMPEG_DIR, 'ffmpeg') : null;
      const finish = (finalFile) => {
        mainWindow?.webContents.send('record:done', { path: finalFile, filename: path.basename(finalFile), isVideo });
      };
      const cleanup = () => { try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch { /* ignore */ } };

      if (!ffmpegBin) { finish(tempPath); return; }

      const encodeArgs = {
        mp3: ['-vn', '-c:a', 'libmp3lame', '-b:a', '320k', '-f', 'mp3'],
        m4a: ['-vn', '-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart', '-f', 'ipod'],
        wav: ['-vn', '-c:a', 'pcm_s16le', '-f', 'wav'],
      };

      let convertArgs = null;
      if (fmt === 'webm') {
        // Remux to add a known duration (MediaRecorder writes WebM without duration)
        convertArgs = ['-y', '-v', 'error', '-i', tempPath, '-c', 'copy', '-f', 'webm', tempPath + '.remux'];
      } else {
        convertArgs = ['-y', '-v', 'error', '-i', tempPath, ...encodeArgs[fmt], finalPath + '.conv'];
      }

      const proc = spawn(ffmpegBin, convertArgs, { stdio: 'ignore' });
      const outTmp = (fmt === 'webm') ? tempPath + '.remux' : finalPath + '.conv';

      proc.on('error', () => finish(tempPath));
      proc.on('close', (code) => {
        try {
          if (code === 0 && fs.existsSync(outTmp) && fs.statSync(outTmp).size > 1024) {
            if (fmt === 'webm') {
              fs.renameSync(outTmp, finalPath);
              finish(finalPath);
            } else {
              fs.renameSync(outTmp, finalPath);
              cleanup();
              finish(finalPath);
            }
          } else {
            try { if (fs.existsSync(outTmp)) fs.unlinkSync(outTmp); } catch { /* ignore */ }
            if (fmt !== 'webm') {
              // Conversion failed: keep the raw recording as .webm instead of losing it
              const fallback = finalPath.replace(/\.[^.]+$/, '') + '.webm';
              try { fs.renameSync(tempPath, fallback); } catch { /* ignore */ }
              logPlayer(`RECORD_CONVERT_FAIL fmt=${fmt} fallback=${fallback}`);
              finish(fallback);
            } else {
              finish(finalPath);
            }
          }
        } catch {
          finish(tempPath);
        }
      });
    });
  });
}

/* ============================== yt-dlp ============================== */

function baseArgs() {
  const args = [
    '--no-playlist',
    '--no-mtime',
    '--no-warnings',
    '--newline',
    '--socket-timeout', '20',
    '--retries', '5',
    '--fragment-retries', '10',
    '--user-agent', CHROME_UA,
    // yt-dlp needs a JS runtime for current challenge/format extraction.
    // The bundled Electron binary can run as Node when this env var is set.
    '--js-runtimes', `node:${process.execPath}`,
    '--extractor-args', 'youtube:player_client=web_embedded,web',
  ];
  if (FFMPEG_DIR) args.push('--ffmpeg-location', FFMPEG_DIR);
  if (settings.torEnabled) {
    // socks5h resolves hostnames at the Tor side, so no DNS request leaves the
    // machine. Port 1 keeps yt-dlp fail-closed if no Tor port is ready yet.
    args.push('--proxy', `socks5h://127.0.0.1:${torPort || 1}`);
  }
  return args;
}

async function exportCookies(url) {
  let list = [];
  try {
    const ses = session.fromPartition(PARTITION);
    list = await ses.cookies.get({ url });
  } catch { return null; }
  if (!list.length) return null;

  const lines = ['# Netscape HTTP Cookie File', '# Generated automatically by DAVE', ''];
  let host = '';
  try { host = new URL(url).hostname; } catch { /* ignore */ }

  for (const c of list) {
    const value = String(c.value ?? '');
    const name = String(c.name ?? '');
    if (!name || /[\t\n\r]/.test(name + value)) continue;
    if (c.expirationDate && c.expirationDate * 1000 < Date.now()) continue;
    const domain = c.domain || host;
    const includeSub = domain.startsWith('.') ? 'TRUE' : 'FALSE';
    const expiry = c.expirationDate ? Math.floor(c.expirationDate) : 0;
    lines.push([domain, includeSub, c.path || '/', c.secure ? 'TRUE' : 'FALSE', expiry, name, value].join('\t'));
  }
  if (lines.length <= 3) return null;

  const file = path.join(app.getPath('temp'), `bv-cookies-${crypto.randomUUID()}.txt`);
  await fsp.writeFile(file, lines.join('\n') + '\n', 'utf8');
  return file;
}

async function runYtDlpJson(url, pageUrl) {
  const cookieFile = await exportCookies(url).catch(() => null);
  return new Promise((resolve, reject) => {
    const args = [...baseArgs(), '-J', '--skip-download'];
    if (pageUrl) args.push('--referer', pageUrl);
    if (cookieFile) args.push('--cookies', cookieFile);
    args.push('--', url);

    const cleanup = () => { if (cookieFile) fsp.unlink(cookieFile).catch(() => {}); };

    const proc = spawn(YTDLP, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }, 30000);

    proc.stdout.on('data', (d) => { out += d.toString(); if (out.length > 8e6) { try { proc.kill(); } catch { /* ignore */ } } });
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      cleanup();
      if (code !== 0) return reject(new Error((err.split('\n').filter(Boolean).pop() || `yt-dlp exited ${code}`)));
      try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
    });
    proc.on('error', (e) => { clearTimeout(timer); cleanup(); reject(e); });
  });
}

function summarizeSubtitles(info) {
  const out = [];
  const seen = new Set();
  const usedLangs = new Set();

  const collect = (groups, automatic) => {
    for (const [lang, list] of Object.entries(groups || {})) {
      if (!Array.isArray(list)) continue;
      const code = String(lang || '').trim().toLowerCase();
      if (automatic && usedLangs.has(code)) continue;
      const pick = list.find((f) => /^(vtt|srt)$/i.test(String(f && f.ext || '')) && /^https?:\/\//i.test(String(f && f.url || '')));
      if (!pick || seen.has(pick.url)) continue;
      seen.add(pick.url);
      if (!automatic && code) usedLangs.add(code);
      out.push({
        label: String(pick.name || lang || '').replace(/\s+/g, ' ').trim().slice(0, 80),
        lang: code,
        url: pick.url,
        automatic,
        source: 'yt-dlp',
      });
      if (out.length >= 12) return;
    }
  };

  collect(info && info.subtitles, false);
  if (out.length < 12) collect(info && info.automatic_captions, true);
  return out.slice(0, 12);
}

function summarizeFormats(info) {
  const raw = Array.isArray(info.formats) ? info.formats : [];
  let video = raw.filter((f) => f.vcodec && f.vcodec !== 'none');
  // Some HLS child playlists lack codec info — use all formats in that case
  if (!video.length) video = raw.filter((f) => f.protocol && f.protocol !== 'storyboard');

  const byHeight = new Map();
  for (const f of video) {
    const h = f.height || 0;
    const res = typeof f.resolution === 'string' && f.resolution.includes('x') ? f.resolution : '';
    const key = h || res || f.format_note || f.format_id;
    const score = (f.tbr || 0) + (f.filesize || f.filesize_approx || 0) / 1e9;
    const prev = byHeight.get(key);
    if (!prev || score > prev._score) {
      byHeight.set(key, {
        _score: score,
        id: f.format_id,
        label: h ? `${h}p` : (res || f.format_note || 'Original quality'),
        height: h,
        ext: f.ext,
        fps: f.fps || 0,
        tbr: Math.round(f.tbr || 0),
        size: f.filesize || f.filesize_approx || 0,
        protocol: f.protocol || '',
        url: f.url || '',
      });
    }
  }

  let list = [...byHeight.values()]
    .sort((a, b) => (b.height - a.height) || (b.tbr - a.tbr))
    .slice(0, 8)
    .map(({ _score, ...rest }) => rest);

  // A single format with no quality info = no point in a picker
  if (list.length === 1 && !list[0].height) list = [];

  const best = raw.find((f) => f.format_id === 'best') || null;
  return {
    title: info.title || '',
    duration: info.duration || 0,
    extractor: info.extractor_key || '',
    formats: list,
    hasAudio: raw.some((f) => f.acodec && f.acodec !== 'none'),
    best: best ? best.format_id : 'bv*+ba/b',
    direct: info.url && !info.entries ? info.url : '',
    protocol: info.protocol || '',
    subtitles: summarizeSubtitles(info),
  };
}

/* ============================== Downloads ============================== */

const dlEvents = new Map();

function emitDownload(id, payload) {
  dlEvents.set(id, { ...(dlEvents.get(id) || {}), ...payload });
  if (dlEvents.size > 200) {
    const oldest = dlEvents.keys().next().value;
    if (oldest !== id) dlEvents.delete(oldest);
  }
  mainWindow?.webContents.send('download:event', { id, ...payload });
}

/* ------------------------------ File names ------------------------------ */

// Names reserved for this session so numbers do not collide between parallel downloads
const reservedNames = new Set();

const videoBase = (n) => `video${String(n).padStart(2, '0')}`;

/** Picks the next video number (video01, video02 ...) from existing and reserved names */
function reserveVideoBase(dir) {
  let max = 0;
  try {
    for (const entry of fs.readdirSync(dir)) {
      const m = /^video(\d+)\./i.exec(entry);
      if (m) max = Math.max(max, Number(m[1]));
    }
  } catch { /* ignore */ }

  for (const name of reservedNames) {
    const m = /^video(\d+)$/i.exec(name);
    if (m) max = Math.max(max, Number(m[1]));
  }

  let n = max + 1;
  while (reservedNames.has(videoBase(n))) n += 1;
  const base = videoBase(n);
  reservedNames.add(base);
  return base;
}

/** Cleans old temporary download folders (e.g. after a previous crash) */
const RECORD_FORMATS = ['webm', 'mp3', 'm4a', 'wav'];

function recordOutputFormat() {
  const v = String(settings.recordFormat || 'webm').toLowerCase();
  return RECORD_FORMATS.includes(v) ? v : 'webm';
}

function nextMediaPath(dir, prefix, ext) {
  let max = 0;
  try {
    for (const entry of fs.readdirSync(dir)) {
      const m = new RegExp(`^${prefix}(\\d+)\\.`).exec(entry);
      if (m) max = Math.max(max, Number(m[1]));
    }
  } catch { /* ignore */ }
  let n = max + 1;
  let file = path.join(dir, `${prefix}${String(n).padStart(2, '0')}.${ext}`);
  while (fs.existsSync(file)) {
    n += 1;
    file = path.join(dir, `${prefix}${String(n).padStart(2, '0')}.${ext}`);
  }
  return file;
}

/* ------------------------------ Download jobs ------------------------------ */

const downloadJobsFile = () => path.join(app.getPath('userData'), 'download-jobs.json');
const MAX_DOWNLOAD_JOBS = 40;
const MAX_AUTO_DOWNLOAD_RETRIES = 2;
let downloadJobsLoaded = false;
let downloadJobsTimer = null;

function jobDirFor(job) {
  return path.join(job.outDir, `.bvtmp-${job.id}`);
}

function removeJobDir(job) {
  try { fs.rmSync(jobDirFor(job), { recursive: true, force: true }); } catch { /* ignore */ }
}

function downloadHasData(job) {
  try {
    const dir = jobDirFor(job);
    if (!fs.existsSync(dir)) return false;
    return fs.readdirSync(dir, { withFileTypes: true }).some((entry) => {
      if (!entry.isFile()) return false;
      try { return fs.statSync(path.join(dir, entry.name)).size > 0; } catch { return false; }
    });
  } catch { return false; }
}

function downloadJobSnapshot(job) {
  return {
    id: job.id,
    url: job.url,
    formatId: job.formatId || '',
    pageUrl: job.pageUrl || '',
    referer: job.referer || '',
    title: job.title || '',
    kind: job.kind || '',
    displayName: job.displayName || '',
    outDir: job.outDir,
    startedAt: job.startedAt || Date.now(),
    updatedAt: job.updatedAt || Date.now(),
    status: job.status,
    percent: Number(job.percent) || 0,
    downloaded: Number(job.downloaded) || 0,
    total: Number(job.total) || 0,
    speed: job.speed || '',
    eta: job.eta || '',
    filename: job.filename || '',
    retryCount: job.retryCount || 0,
    message: job.message || '',
  };
}

function normalizePersistedDownload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '');
  const url = String(raw.url || '');
  if (!id || !/^https?:\/\//i.test(url)) return null;

  const rawStatus = String(raw.status || 'paused');
  let status = '';
  if (rawStatus === 'paused' || rawStatus === 'error') status = rawStatus;
  else if (['starting', 'downloading', 'merging', 'resuming', 'retrying', 'pausing'].includes(rawStatus)) status = 'paused';
  else return null;

  const outDir = String(raw.outDir || settings.outputDir) || settings.outputDir;
  const job = {
    id,
    url,
    formatId: raw.formatId ? String(raw.formatId) : '',
    pageUrl: String(raw.pageUrl || ''),
    referer: String(raw.referer || ''),
    title: String(raw.title || '').slice(0, 300),
    kind: String(raw.kind || ''),
    displayName: /^video\d+$/i.test(String(raw.displayName || '')) ? String(raw.displayName) : '',
    outDir,
    startedAt: Number(raw.startedAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
    status,
    percent: Math.max(0, Math.min(100, Number(raw.percent) || 0)),
    downloaded: Math.max(0, Number(raw.downloaded) || 0),
    total: Math.max(0, Number(raw.total) || 0),
    speed: String(raw.speed || ''),
    eta: String(raw.eta || ''),
    filename: String(raw.filename || ''),
    retryCount: 0,
    message: String(raw.message || '').slice(0, 500),
    proc: null,
    cancelled: false,
    pauseRequested: false,
    retryTimer: null,
    runSeq: 0,
    cookieFile: '',
    pathFile: '',
    titleFile: '',
  };
  if (!job.displayName) job.displayName = reserveVideoBase(outDir);
  return job;
}

function loadDownloadJobs() {
  if (downloadJobsLoaded) return;
  downloadJobsLoaded = true;
  let rows = [];
  try { rows = JSON.parse(fs.readFileSync(downloadJobsFile(), 'utf8')); } catch { return; }
  if (!Array.isArray(rows)) return;
  const sorted = rows.slice(0, MAX_DOWNLOAD_JOBS)
    .sort((a, b) => (Number(b && b.updatedAt) || 0) - (Number(a && a.updatedAt) || 0));
  for (const raw of sorted) {
    const job = normalizePersistedDownload(raw);
    if (!job || downloads.has(job.id)) continue;
    downloads.set(job.id, job);
    reservedNames.add(job.displayName);
  }
}

function writeDownloadJobsNow() {
  if (downloadJobsTimer) {
    clearTimeout(downloadJobsTimer);
    downloadJobsTimer = null;
  }
  try {
    const list = [...downloads.values()]
      .filter((job) => job && job.id && job.url && !['done', 'cancelled'].includes(job.status))
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
      .map(downloadJobSnapshot)
      .slice(0, MAX_DOWNLOAD_JOBS);
    fs.mkdirSync(path.dirname(downloadJobsFile()), { recursive: true });
    fs.writeFileSync(downloadJobsFile(), JSON.stringify(list, null, 2));
  } catch { /* ignore */ }
}

function schedulePersistDownloads() {
  if (downloadJobsTimer) return;
  downloadJobsTimer = setTimeout(() => {
    downloadJobsTimer = null;
    writeDownloadJobsNow();
  }, 1200);
}

function jobEvent(job, status, extra = {}) {
  return {
    status,
    title: job.displayName || job.title || 'video',
    url: job.url,
    percent: Number(job.percent) || 0,
    downloaded: Number(job.downloaded) || 0,
    total: Number(job.total) || 0,
    speed: job.speed || '',
    eta: job.eta || '',
    filename: job.filename || '',
    retryCount: job.retryCount || 0,
    message: job.message || '',
    ...extra,
  };
}

function isRetryableDownloadError(message) {
  const text = String(message || '');
  if (!text) return true;
  if (/Unsupported URL|is not a valid URL|Invalid URL|Private video|Video unavailable|This video is unavailable|Sign in|Login required|Requested format is not available|No video formats found|HTTP Error (?:400|401|403|404|405|410|451)\b|DRM|geo[- ]?restricted|not available in your country|No space left|Read-only file system|Permission denied|EACCES|EROFS|ENOSPC/i.test(text)) return false;
  return true;
}

function cleanStaleJobs(dir) {
  const keep = new Set();
  for (const job of downloads.values()) {
    if (job && job.outDir === dir) keep.add(`.bvtmp-${job.id}`);
  }
  try {
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.startsWith('.bvtmp-') || keep.has(entry)) continue;
      const full = path.join(dir, entry);
      try {
        if (Date.now() - fs.statSync(full).mtimeMs > 7 * 24 * 3600 * 1000) fs.rmSync(full, { recursive: true, force: true });
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

async function beginDownload(job, eventStatus = 'starting') {
  if (!job || job.proc || job.launching || job.cancelled) return false;
  job.launching = true;
  job.pauseRequested = false;
  job.message = '';
  job.status = eventStatus === 'resuming' ? 'resuming' : 'starting';
  job.updatedAt = Date.now();
  emitDownload(job.id, jobEvent(job, eventStatus));
  schedulePersistDownloads();

  let cookieFile = null;
  const cleanupFiles = async () => {
    for (const file of [cookieFile, job.pathFile, job.titleFile]) {
      if (!file) continue;
      try { await fsp.unlink(file); } catch { /* ignore */ }
    }
    job.cookieFile = '';
    job.pathFile = '';
    job.titleFile = '';
  };
  const abortCancelled = async () => {
    await cleanupFiles();
    removeJobDir(job);
    reservedNames.delete(job.displayName);
    downloads.delete(job.id);
    emitDownload(job.id, jobEvent(job, 'cancelled'));
    writeDownloadJobsNow();
    return false;
  };

  try {
    try { fs.mkdirSync(job.outDir, { recursive: true }); } catch { /* ignore */ }
    cleanStaleJobs(job.outDir);
    try { fs.mkdirSync(jobDirFor(job), { recursive: true }); } catch { /* ignore */ }

    cookieFile = await exportCookies(job.url).catch(() => null);
    job.cookieFile = cookieFile || '';
    if (job.cancelled) return await abortCancelled();

    if (job.pauseRequested) {
      await cleanupFiles();
      job.status = 'paused';
      job.updatedAt = Date.now();
      emitDownload(job.id, jobEvent(job, 'paused'));
      writeDownloadJobsNow();
      return false;
    }

    job.pathFile = path.join(app.getPath('temp'), `bv-path-${job.id}.txt`);
    job.titleFile = path.join(app.getPath('temp'), `bv-title-${job.id}.txt`);
    const pathFile = job.pathFile;
    const titleFile = job.titleFile;

    const args = [
      ...baseArgs(),
      '--concurrent-fragments', '8',
      '--progress-template',
      'PROG|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes_estimate)s',
      '--print-to-file', 'after_move:filepath', pathFile,
      '--print-to-file', 'after_move:title', titleFile,
      '--merge-output-format', 'mp4',
      '-o', path.join(jobDirFor(job), 'media.%(ext)s'),
    ];
    if (job.formatId) args.push('-f', job.formatId);
    else args.push('-f', 'bv*+ba/b');
    if (job.referer || job.pageUrl) args.push('--referer', job.referer || job.pageUrl);
    if (cookieFile) args.push('--cookies', cookieFile);
    args.push('--', job.url);

    let proc;
    try {
      proc = spawn(YTDLP, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      });
    } catch (e) {
      await cleanupFiles();
      job.status = 'error';
      job.message = String((e && e.message) || e);
      job.updatedAt = Date.now();
      if (!downloadHasData(job)) removeJobDir(job);
      emitDownload(job.id, jobEvent(job, 'error', { message: job.message }));
      writeDownloadJobsNow();
      return false;
    }
    job.proc = proc;

    let stderr = '';
    let buffer = '';
    let settled = false;

    const finish = async (code, spawnError) => {
      if (settled) return;
      settled = true;
      if (job.proc === proc) job.proc = null;

      let finalPath = '';
      let ytTitle = '';
      if (!spawnError) {
        try { finalPath = (await fsp.readFile(pathFile, 'utf8')).trim(); } catch { /* ignore */ }
        try { ytTitle = (await fsp.readFile(titleFile, 'utf8')).trim(); } catch { /* ignore */ }
      }
      await cleanupFiles();

      if (!spawnError && code === 0 && finalPath && fs.existsSync(finalPath)) {
        try {
          const ext = (path.extname(finalPath) || '.mp4').replace(/^\./, '');
          let base = job.displayName || reserveVideoBase(job.outDir);
          while (fs.existsSync(path.join(job.outDir, `${base}.${ext}`))) {
            reservedNames.delete(base);
            base = reserveVideoBase(job.outDir);
          }
          const dest = path.join(job.outDir, `${base}.${ext}`);
          await fsp.rename(finalPath, dest);
          finalPath = dest;
        } catch {
          try {
            const dest = path.join(job.outDir, `${job.displayName || reserveVideoBase(job.outDir)}${path.extname(finalPath) || '.mp4'}`);
            await fsp.rename(finalPath, dest);
            finalPath = dest;
          } catch { /* keep whatever exists */ }
        }
        reservedNames.delete(job.displayName);
        removeJobDir(job);
        job.status = 'done';
        job.percent = 100;
        job.updatedAt = Date.now();
        downloads.delete(job.id);
        emitDownload(job.id, jobEvent(job, 'done', {
          percent: 100,
          path: finalPath,
          filename: path.basename(finalPath),
        }));
        const history = readHistory();
        history.unshift({
          id: job.id,
          title: job.title || ytTitle || path.basename(finalPath),
          filename: path.basename(finalPath),
          path: finalPath,
          url: job.url,
          kind: job.kind || '',
          at: Date.now(),
        });
        writeHistory(history);
        writeDownloadJobsNow();
        return;
      }

      if (job.cancelled) {
        removeJobDir(job);
        reservedNames.delete(job.displayName);
        downloads.delete(job.id);
        emitDownload(job.id, jobEvent(job, 'cancelled'));
        writeDownloadJobsNow();
        return;
      }

      if (job.pauseRequested) {
        job.status = 'paused';
        job.updatedAt = Date.now();
        emitDownload(job.id, jobEvent(job, 'paused'));
        writeDownloadJobsNow();
        return;
      }

      let message = '';
      if (spawnError) {
        const missing = spawnError && spawnError.code === 'ENOENT';
        message = missing
          ? 'yt-dlp is missing — rebuild the package or install it'
          : String((spawnError && spawnError.message) || spawnError);
      } else {
        message = stderr.split('\n').filter((line) => line.trim() && !line.includes('WARNING')).pop()
          || `Download failed (code ${code})`;
        message = message.replace(/^ERROR:\s*/, '');
      }
      job.message = message;
      job.updatedAt = Date.now();

      const attempt = (job.retryCount || 0) + 1;
      if (!spawnError && isRetryableDownloadError(message) && attempt <= MAX_AUTO_DOWNLOAD_RETRIES) {
        job.retryCount = attempt;
        job.status = 'retrying';
        emitDownload(job.id, jobEvent(job, 'retrying', { attempt, max: MAX_AUTO_DOWNLOAD_RETRIES }));
        writeDownloadJobsNow();
        job.retryTimer = setTimeout(() => {
          job.retryTimer = null;
          if (job.cancelled || job.pauseRequested) return;
          beginDownload(job, 'resuming').catch((e) => {
            job.status = 'error';
            job.message = String((e && e.message) || e);
            job.updatedAt = Date.now();
            emitDownload(job.id, jobEvent(job, 'error', { message: job.message }));
            writeDownloadJobsNow();
          });
        }, 2000 * attempt);
        return;
      }

      job.status = 'error';
      if (!downloadHasData(job)) removeJobDir(job);
      emitDownload(job.id, jobEvent(job, 'error', { message }));
      writeDownloadJobsNow();
    };

    proc.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        const text = line.trim();
        if (!text) continue;

        if (text.startsWith('PROG|')) {
          const [, pct, speed, eta, done, total] = text.split('|');
          const percent = parseFloat(String(pct).replace('%', '').trim());
          if (Number.isFinite(percent)) job.percent = percent;
          job.status = 'downloading';
          job.speed = (speed || '').trim();
          job.eta = (eta || '').trim();
          job.downloaded = Number(done) || 0;
          job.total = Number(total) || 0;
          job.updatedAt = Date.now();
          emitDownload(job.id, jobEvent(job, 'downloading'));
          schedulePersistDownloads();
        } else if (text.includes('Destination:')) {
          const name = text.split('Destination:').pop().trim();
          const ext = path.extname(name) || '.mp4';
          // Temp name inside the work folder is never shown to the user
          job.filename = `${job.displayName || 'video'}${ext}`;
          job.updatedAt = Date.now();
          emitDownload(job.id, jobEvent(job, job.status === 'merging' ? 'merging' : 'downloading'));
        } else if (text.includes('[Merger]') || text.includes('[FixupM3u8]')) {
          job.status = 'merging';
          job.updatedAt = Date.now();
          emitDownload(job.id, jobEvent(job, 'merging'));
          schedulePersistDownloads();
        }
      }
    });

    proc.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 20000) stderr = stderr.slice(-20000);
    });
    proc.on('close', (code) => { finish(code, null).catch(() => {}); });
    proc.on('error', (e) => { finish(1, e).catch(() => {}); });
    return true;
  } finally {
    job.launching = false;
  }
}

async function startDownload({ url, formatId, pageUrl, referer, title, kind }) {
  if (!url || !/^https?:\/\//i.test(url)) throw new Error('Invalid URL');

  loadDownloadJobs();
  const id = crypto.randomUUID();
  const outDir = settings.outputDir;
  try { fs.mkdirSync(outDir, { recursive: true }); } catch { /* ignore */ }
  cleanStaleJobs(outDir);

  const now = Date.now();
  const job = {
    id,
    url,
    formatId: formatId || '',
    pageUrl: pageUrl || '',
    referer: referer || '',
    title: title || '',
    kind: kind || '',
    displayName: reserveVideoBase(outDir),
    outDir,
    startedAt: now,
    updatedAt: now,
    status: 'starting',
    percent: 0,
    downloaded: 0,
    total: 0,
    speed: '',
    eta: '',
    filename: '',
    retryCount: 0,
    message: '',
    proc: null,
    cancelled: false,
    pauseRequested: false,
    retryTimer: null,
    runSeq: 0,
    launching: false,
    cookieFile: '',
    pathFile: '',
    titleFile: '',
  };
  downloads.set(id, job);
  schedulePersistDownloads();

  try {
    await beginDownload(job, 'starting');
  } catch (e) {
    job.status = 'error';
    job.message = String((e && e.message) || e);
    job.updatedAt = Date.now();
    emitDownload(id, jobEvent(job, 'error', { message: job.message }));
    writeDownloadJobsNow();
  }
  return { id };
}

function pauseDownload(id) {
  const job = downloads.get(id);
  if (!job || job.cancelled) return false;
  if (['paused', 'error', 'done', 'cancelled'].includes(job.status)) return false;

  if (job.retryTimer) {
    clearTimeout(job.retryTimer);
    job.retryTimer = null;
    job.pauseRequested = true;
    job.status = 'paused';
    job.updatedAt = Date.now();
    emitDownload(job.id, jobEvent(job, 'paused'));
    writeDownloadJobsNow();
    return true;
  }

  if (job.proc) {
    if (job.pauseRequested) return true;
    job.pauseRequested = true;
    job.status = 'pausing';
    job.updatedAt = Date.now();
    emitDownload(job.id, jobEvent(job, 'pausing'));
    try { job.proc.kill('SIGINT'); } catch { /* ignore */ }
    setTimeout(() => {
      if (job.proc && job.pauseRequested) {
        try { job.proc.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }, 4000);
    schedulePersistDownloads();
    return true;
  }

  if (job.launching) {
    job.pauseRequested = true;
    job.status = 'pausing';
    job.updatedAt = Date.now();
    emitDownload(job.id, jobEvent(job, 'pausing'));
    schedulePersistDownloads();
    return true;
  }
  return false;
}

async function resumeDownload(id) {
  const job = downloads.get(id);
  if (!job) return { ok: false, error: 'Download not found' };
  if (job.cancelled) return { ok: false, error: 'Download canceled' };
  if (job.proc || job.launching) return { ok: false, error: 'Already running' };
  if (!['paused', 'error'].includes(job.status)) return { ok: false, error: 'Not paused' };

  job.pauseRequested = false;
  job.cancelled = false;
  job.retryCount = 0;
  job.message = '';
  job.updatedAt = Date.now();
  job.status = 'resuming';
  writeDownloadJobsNow();
  await beginDownload(job, 'resuming');
  return { ok: true };
}

function cancelDownload(id) {
  const job = downloads.get(id);
  if (!job) return false;

  job.cancelled = true;
  if (job.retryTimer) {
    clearTimeout(job.retryTimer);
    job.retryTimer = null;
  }
  if (job.proc) {
    try { job.proc.kill('SIGINT'); } catch { /* ignore */ }
    setTimeout(() => {
      if (job.proc) {
        try { job.proc.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }, 4000);
    schedulePersistDownloads();
    return true;
  }
  if (job.launching) return true;

  removeJobDir(job);
  reservedNames.delete(job.displayName);
  downloads.delete(id);
  emitDownload(id, jobEvent(job, 'cancelled'));
  writeDownloadJobsNow();
  return true;
}

/* ============================== Window ============================== */

/* ============================== Copy & paste ============================== */

function playerUrlFor(srcUrl, refUrl, pageUrl, pageTitle) {
  let type = 'file';
  if (/\.m3u8(\?|#|$)/i.test(srcUrl)) type = 'hls';
  else if (/\.mpd(\?|#|$)/i.test(srcUrl)) type = 'dash';
  const url = new URL('file://' + path.join(UI_DIR, 'player.html'));
  url.searchParams.set('src', srcUrl);
  url.searchParams.set('type', type);
  url.searchParams.set('ref', refUrl || '');
  url.searchParams.set('page', pageUrl || '');
  if (pageTitle) url.searchParams.set('title', pageTitle);
  url.searchParams.set('t', MEDIA_TOKEN);
  return url.href;
}

function attachEditing(contents) {
  // Copy/paste shortcuts work even without a menu bar
  contents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && !input.isAutoRepeat && String(input.key || '').toUpperCase() === 'F1') {
      event.preventDefault();
      mainWindow?.webContents.send('guide:toggle');
      return;
    }
    if (!(input.control || input.meta) || input.type !== 'keyDown') return;
    const key = String(input.key || '').toLowerCase();
    if (!input.alt) {
      const tabCommand = (payload) => mainWindow?.webContents.send('tabs:command', payload);
      if (key === 't' && !input.shift && !input.isAutoRepeat) {
        event.preventDefault();
        tabCommand({ action: 'new' });
        return;
      }
      if (key === 'w' && !input.shift && !input.isAutoRepeat) {
        event.preventDefault();
        tabCommand({ action: 'close' });
        return;
      }
      if (key === 'tab') {
        event.preventDefault();
        tabCommand({ action: input.shift ? 'prev' : 'next' });
        return;
      }
      if (/^[1-9]$/.test(key)) {
        event.preventDefault();
        tabCommand({ action: 'select', index: Number(key) - 1, last: key === '9' });
        return;
      }
    }
    if (key === 'h') {
      event.preventDefault();
      if (!input.isAutoRepeat) mainWindow?.webContents.send('history:toggle');
    }
    else if (key === 'c') { contents.copy(); event.preventDefault(); }
    else if (key === 'v') { contents.paste(); event.preventDefault(); }
    else if (key === 'x') { contents.cut(); event.preventDefault(); }
    else if (key === 'a') { contents.selectAll(); event.preventDefault(); }
  });

  contents.on('context-menu', (_event, params) => {
    const template = [];
    const hasSelection = Boolean(params.selectionText && params.selectionText.trim());
    const win = BrowserWindow.fromWebContents(contents) || mainWindow;

    if (params.isEditable) {
      template.push(
        { label: t('menu.undo'), role: 'undo', enabled: params.editFlags.canUndo },
        { label: t('menu.redo'), role: 'redo', enabled: params.editFlags.canRedo },
        { type: 'separator' },
        { label: t('menu.cut'), role: 'cut', enabled: params.editFlags.canCut },
        { label: t('menu.copy'), role: 'copy', enabled: params.editFlags.canCopy },
        { label: t('menu.paste'), role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { label: t('menu.selectAll'), role: 'selectAll' },
      );
    } else if (hasSelection) {
      template.push(
        { label: t('menu.copy'), role: 'copy' },
        {
          label: t('menu.searchWeb'),
          click: () => mainWindow?.webContents.send('nav:open', `https://www.google.com/search?q=${encodeURIComponent(params.selectionText.trim())}`),
        },
      );
    }

    if (params.linkURL && /^https?:/i.test(params.linkURL)) {
      if (template.length) template.push({ type: 'separator' });
      template.push(
        { label: t('menu.openLink'), click: () => mainWindow?.webContents.send('nav:open', params.linkURL) },
        { label: t('menu.openLinkNewTab'), click: () => mainWindow?.webContents.send('tabs:command', { action: 'open', url: params.linkURL }) },
        { label: t('menu.copyLink'), click: () => clipboard.writeText(params.linkURL) },
        { label: t('menu.openExternal'), click: () => shell.openExternal(params.linkURL) },
      );
    }

    if (params.srcURL && (params.mediaType === 'video' || params.mediaType === 'audio')) {
      if (template.length) template.push({ type: 'separator' });
      const mediaRef = params.frameURL || params.pageURL || '';
      template.push(
        { label: t('menu.openPlayer'), click: () => mainWindow?.webContents.send('nav:open', playerUrlFor(params.srcURL, mediaRef, params.pageURL || '', contents.getTitle ? contents.getTitle() : '')) },
        { label: t('menu.copyMediaUrl'), click: () => clipboard.writeText(params.srcURL) },
        { label: t('menu.downloadFile'), click: () => mainWindow?.webContents.send('download:quick', { url: params.srcURL, pageUrl: params.pageURL, referer: mediaRef }) },
      );
    }

    if (params.srcURL && params.mediaType === 'image') {
      if (template.length) template.push({ type: 'separator' });
      template.push(
        { label: t('menu.copyImageUrl'), click: () => clipboard.writeText(params.srcURL) },
        { label: t('menu.saveImage'), click: () => contents.downloadURL(params.srcURL) },
      );
    }

    if (!template.length) {
      template.push(
        { label: t('menu.back'), click: () => contents.goBack(), enabled: contents.canGoBack() },
        { label: t('menu.forward'), click: () => contents.goForward(), enabled: contents.canGoForward() },
        { label: t('menu.reload'), click: () => contents.reload() },
        { label: t('menu.hardReload'), click: () => contents.reloadIgnoringCache() },
      );
    }

    if (params.pageURL) {
      if (template.length) template.push({ type: 'separator' });
      template.push({ label: t('menu.copyPageUrl'), click: () => clipboard.writeText(params.pageURL) });
    }

    Menu.buildFromTemplate(template).popup({ window: win });
  });
}

function createWindow(options = {}) {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 1240,
    minHeight: 720,
    show: false,
    backgroundColor: '#0a0e15',
    autoHideMenuBar: true,
    title: 'DAVE',
    icon: path.join(APP_ROOT, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true,
      plugins: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  if (process.env.BV_DEBUG === '1') {
    mainWindow.webContents.on('console-message', (...a) => {
      const msg = typeof a[2] === 'string' ? a[2] : (a[1] && a[1].message);
      if (msg) console.log('RENDERER:', msg);
    });
  }

  mainWindow.loadFile(path.join(UI_DIR, 'index.html'));

  mainWindow.once('ready-to-show', () => {
    if (!options.hidden) mainWindow.show();
  });

  mainWindow.webContents.on('did-attach-webview', (_e, guest) => {
    try { guest.setWebRTCIPHandlingPolicy(torWebRtcPolicy()); } catch { /* ignore */ }
    const resetPageProtection = () => {
      adblockState.blocked = 0;
      popupsBlocked = 0;
      redirectsBlocked = 0;
      notifiedProtectionHosts.clear();
      popupAttempts.clear();
      navigationBypassUntil = 0;
      mediaGuards.delete(guest);
      pushAdblockStats();
    };
    guest.on('console-message', (_ev, ...a) => {
      const msg = (a[0] && typeof a[0] === 'object' && typeof a[0].message === 'string')
        ? a[0].message
        : (typeof a[1] === 'string' ? a[1] : (typeof a[0] === 'string' ? a[0] : ''));
      if (msg && String(msg).startsWith('[bv-rec]')) logPlayer(String(msg));
    });
    guest.on('dom-ready', () => {
      if (adblockState.enabled && cosmeticCss) guest.insertCSS(cosmeticCss).catch(() => {});
      schedulePageExtraction(guest);
    });
    guest.on('did-navigate', () => {
      resetPageProtection();
      schedulePageExtraction(guest);
    });
    guest.on('did-navigate-in-page', (_ev, _url, isMainFrame) => {
      if (isMainFrame) schedulePageExtraction(guest);
    });
    guest.once('destroyed', () => {
      const gid = guest.id;
      const timer = pageExtraction.timers.get(gid);
      if (timer) clearTimeout(timer);
      pageExtraction.timers.delete(gid);
      pageExtraction.sequence.delete(gid);
    });
    guest.on('will-navigate', (details) => {
      if (!details || details.isMainFrame === false) return;
      const target = details.url || '';
      const current = guest.getURL();
      const reason = navigationBlockReason(target, current, {
        bypass: Date.now() < navigationBypassUntil,
        learnedHosts: settings.blockedHosts,
        guardActive: guardFor(guest).active,
      });
      if (!reason) return;
      details.preventDefault();
      notifyProtection('navigation', target, current);
    });
    guest.on('will-redirect', (details) => {
      if (!details || details.isMainFrame === false) return;
      const target = details.url || '';
      const current = guest.getURL();
      const reason = navigationBlockReason(target, current, {
        bypass: Date.now() < navigationBypassUntil,
        learnedHosts: settings.blockedHosts,
        guardActive: guardFor(guest).active,
      });
      if (!reason) return;
      details.preventDefault();
      const initiatorUrl = details.initiator && details.initiator.url ? details.initiator.url : '';
      const learn = reason === 'guard' && !(initiatorUrl && sameSite(initiatorUrl, target));
      notifyProtection('redirect', target, current, { learn });
    });
    guest.setWindowOpenHandler((details) => {
      const url = details.url || '';
      const current = guest.getURL();
      if (process.env.BV_DEBUG === '1') {
        console.log('POPUP:', url, '| disposition:', details.disposition, '| from:', current);
      }
      if (!/^https?:\/\//i.test(url)) return { action: 'deny' };
      if (isVerificationUrl(url)) {
        // Human-verification flows should remain usable.
        mainWindow?.webContents.send('nav:open', url);
        return { action: 'deny' };
      }
      // Never let a page-initiated window replace the page or open an ad tab.
      // The toast action lets the user open it explicitly when it is legitimate.
      // Only repeated off-site popups during video are remembered, so a single
      // intentional popup (login, share, payment) is not permanently blocked.
      const referrerUrl = details.referrer && details.referrer.url ? details.referrer.url : '';
      const ownSitePopup = sameSite(current, url) || (referrerUrl && sameSite(referrerUrl, url));
      let learn = false;
      if (guardFor(guest).active && !ownSitePopup) {
        const host = hostnameOf(url);
        if (host) {
          const count = (popupAttempts.get(host) || 0) + 1;
          popupAttempts.set(host, count);
          learn = count >= 2;
        }
      }
      notifyProtection('popup', url, current, { learn });
      return { action: 'deny' };
    });
    guest.on('enter-html-full-screen', () => mainWindow?.setFullScreen(true));
    guest.on('leave-html-full-screen', () => mainWindow?.setFullScreen(false));
    guest.on('render-process-gone', (_event, details) => {
      const reason = details && details.reason ? String(details.reason) : '';
      if (reason === 'clean-exit') return;
      mainWindow?.webContents.send('guest:crashed', { id: guest.id, reason });
    });
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('render-process-gone', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
  });

  mainWindow.on('closed', () => { mainWindow = null; });
}

/* ============================== IPC ============================== */

function registerIpc() {
  // DAVE's own navigation actions (address bar, back/forward, clean player, blocked-link action)
  // must be allowed even while the page guard is active.
  ipcMain.on('nav:allow', () => { navigationBypassUntil = Date.now() + 4000; });

  /* ------------------------------ Bookmarks ------------------------------ */

  ipcMain.handle('bookmarks:list', () => readBookmarks());

  ipcMain.handle('bookmarks:toggle', (_e, payload = {}) => {
    const url = String(payload.url || '').trim();
    if (!/^https?:/i.test(url)) return { ok: false, added: false, list: readBookmarks() };
    const list = readBookmarks();
    const idx = list.findIndex((b) => b.url === url);
    if (idx >= 0) {
      list.splice(idx, 1);
      writeBookmarks(list);
      return { ok: true, added: false, list };
    }
    const title = String(payload.title || '').replace(/\s+/g, ' ').trim().slice(0, 120)
      || (() => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } })();
    list.unshift({ id: crypto.randomUUID(), url, title, addedAt: Date.now() });
    writeBookmarks(list);
    return { ok: true, added: true, list };
  });

  ipcMain.handle('bookmarks:remove', (_e, id) => {
    const list = readBookmarks().filter((b) => b.id !== id);
    writeBookmarks(list);
    return list;
  });

  ipcMain.handle('bookmarks:update', (_e, { id, title } = {}) => {
    const list = readBookmarks();
    const item = list.find((b) => b.id === id);
    if (item && typeof title === 'string') {
      item.title = title.replace(/\s+/g, ' ').trim().slice(0, 120) || item.title;
      writeBookmarks(list);
    }
    return list;
  });

  ipcMain.handle('bookmarks:clear', () => { writeBookmarks([]); return []; });

  /* ------------------------------ Browsing history ------------------------------ */

  ipcMain.handle('browsing:history', () => readBrowseHistory());
  ipcMain.handle('browsing:history-add', (_e, payload = {}) => addBrowseHistory(payload && payload.url, payload && payload.title));
  ipcMain.handle('browsing:history-remove', (_e, url) => removeBrowseHistory(url));
  ipcMain.handle('browsing:history-clear', () => clearBrowseHistory());

  ipcMain.handle('adblock:state', () => ({
    enabled: adblockState.enabled,
    blocked: adblockState.blocked,
    popups: popupsBlocked,
    redirects: redirectsBlocked,
    available: Boolean(adblockState.engine),
    reason: adblockState.reason,
  }));

  ipcMain.handle('adblock:toggle', () => {
    adblockState.enabled = !adblockState.enabled;
    settings.adblock = adblockState.enabled;
    saveSettings();
    if (!adblockState.enabled) adblockState.blocked = 0;
    pushAdblockStats();
    return {
      enabled: adblockState.enabled,
      blocked: adblockState.blocked,
      popups: popupsBlocked,
      redirects: redirectsBlocked,
      available: Boolean(adblockState.engine),
      reason: adblockState.reason,
    };
  });

  ipcMain.handle('player:token', () => MEDIA_TOKEN);
  ipcMain.handle('watch:list', () => listWatchPositions());
  ipcMain.handle('watch:remove', (_e, id) => {
    removeWatchPositionById(String(id || ''));
    return listWatchPositions();
  });
  ipcMain.handle('watch:clear', () => {
    clearAllWatchPositions();
    return [];
  });
  ipcMain.handle('tabs:load', () => readSessionTabs());
  ipcMain.handle('tabs:save', (_e, payload) => writeSessionTabs(payload));
  ipcMain.on('tabs:save-sync', (event, payload) => {
    event.returnValue = writeSessionTabs(payload);
  });
  ipcMain.handle('window:close', () => {
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
    }, 0);
    return true;
  });

  /* ------------------------------ Maintenance / cache ------------------------------ */

  const mediaDuration = (bin, file) => new Promise((resolve) => {
    const proc = spawn(bin, ['-hide_banner', '-i', file]);
    let err = '';
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', () => resolve(0));
    proc.on('close', () => {
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
      resolve(m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0);
    });
  });

  ipcMain.handle('record:segments', (_e, payload = {}) => {
    try {
      const file = String(payload.path || '');
      const boundaries = Array.isArray(payload.boundaries) ? payload.boundaries : [];
      if (!file || !fs.existsSync(file)) return false;
      fs.writeFileSync(file + '.segments.json', JSON.stringify({ file, boundaries, duration: payload.duration || 0 }, null, 2));
      logPlayer(`RECORD_SEGMENTS file=${path.basename(file)} boundaries=${boundaries.join(',')}`);
      return true;
    } catch { return false; }
  });

  ipcMain.handle('record:split', async (_e, payload = {}) => {
    try {
      const file = String(payload.path || '');
      const raw = Array.isArray(payload.boundaries) ? payload.boundaries : [];
      if (!file || !fs.existsSync(file) || raw.length === 0) return { ok: false };
      // Auto-split is optional and off by default (approximate position)
      if (settings.splitRecordings !== true) return { ok: false, skipped: true };
      const bin = FFMPEG_DIR ? path.join(FFMPEG_DIR, 'ffmpeg') : null;
      if (!bin) return { ok: false };

      const duration = await mediaDuration(bin, file);
      if (!(duration > 1)) return { ok: false };

      const cuts = raw
        .map(Number)
        .filter((t) => Number.isFinite(t) && t > 0.8 && t < duration - 0.8)
        .sort((a, b) => a - b)
        .filter((t, i, arr) => i === 0 || t - arr[i - 1] > 0.8);
      if (cuts.length === 0) return { ok: false };

      const ext = path.extname(file) || '.webm';
      const base = file.slice(0, -ext.length);
      const edges = [0, ...cuts, duration];
      const files = [];

      for (let i = 0; i < edges.length - 1; i += 1) {
        const out = `${base}-${i + 1}${ext}`;
        const dur = edges[i + 1] - edges[i];
        // Stream copy, no re-encoding (Opus/WebM)
        // Important: -ss after -i — with WebM/Opus, seeking before -i produces a corrupt file
        const done = await runFfmpeg(bin, ['-y', '-v', 'error', '-i', file, '-ss', String(edges[i]), '-t', String(dur), '-c', 'copy', out]);
        if (done && fs.existsSync(out) && fs.statSync(out).size > 512) files.push(out);
      }

      logPlayer(`RECORD_SPLIT file=${path.basename(file)} cuts=${cuts.length} parts=${files.length}`);
      return { ok: files.length > 1, files };
    } catch (err) {
      return { ok: false, error: String(err && err.message) };
    }
  });

  ipcMain.handle('cache:clear', async (_e, opts = {}) => {
    const withCookies = Boolean(opts && opts.cookies);
    const sessions = [session.fromPartition(PARTITION), session.defaultSession];
    let ok = true;
    for (const ses of sessions) {
      try {
        await ses.clearCache();
        try { await ses.clearCodeCaches({}); } catch { /* unsupported in some versions */ }
        try { await ses.clearHostResolverCache(); } catch { /* ignore */ }
        if (withCookies) {
          await ses.clearStorageData({
            storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage', 'shadercache', 'websql'],
          });
        }
      } catch { ok = false; }
    }
    logPlayer(`CACHE_CLEAR cookies=${withCookies} ok=${ok}`);
    return { ok, cookies: withCookies };
  });

  ipcMain.handle('streams:list', () => [...streams.values()]);
  ipcMain.handle('streams:clear', () => {
    streams.clear();
    variantIndex.clear();
    hlsByKey.clear();
    hlsVariantKey.clear();
    hlsVariantName.clear();
    stats.segments = 0;
    return true;
  });

  ipcMain.handle('streams:restore', (_e, pageUrl) => restoreStreams(String(pageUrl || '')));

  ipcMain.handle('streams:remove', (_e, ids) => {
    for (const id of Array.isArray(ids) ? ids : []) {
      const item = streams.get(id);
      if (!item) continue;
      forgetStreamKeys(id);
      streams.delete(id);
    }
    return true;
  });

  ipcMain.handle('stream:formats', async (_e, { url, pageUrl, referer }) => {
    try {
      const info = await runYtDlpJson(url, referer || pageUrl);
      if (process.env.BV_DEBUG === '1') console.log('FORMATS_OK', url.slice(0, 80), (info.formats || []).length);
      return { ok: true, data: summarizeFormats(info) };
    } catch (e) {
      if (process.env.BV_DEBUG === '1') console.log('FORMATS_FAIL', url.slice(0, 80), String(e && e.message || e));
      return { ok: false, error: String(e.message || e) };
    }
  });

  ipcMain.handle('download:start', async (_e, opts) => {
    try {
      const { id } = await startDownload(opts);
      return { ok: true, id };
    } catch (e) {
      return { ok: false, error: String(e.message || e) };
    }
  });

  ipcMain.handle('download:cancel', (_e, id) => {
    return cancelDownload(id);
  });
  ipcMain.handle('download:pause', (_e, id) => pauseDownload(id));
  ipcMain.handle('download:resume', (_e, id) => resumeDownload(id));

  ipcMain.handle('downloads:active', () => [...downloads.values()]
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
    .map(downloadJobSnapshot));
  ipcMain.handle('downloads:history', () => readHistory());
  ipcMain.handle('downloads:clear-history', () => { writeHistory([]); return true; });

  ipcMain.handle('shell:open-folder', (_e, filePath) => {
    if (filePath) shell.showItemInFolder(filePath);
    else shell.openPath(settings.outputDir);
    return true;
  });
  ipcMain.handle('shell:open-external', (_e, url) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return true;
  });

  ipcMain.handle('settings:get', () => ({
    ...settings,
    ytdlp: YTDLP,
    ffmpeg: FFMPEG_DIR ? path.join(FFMPEG_DIR, 'ffmpeg') : 'ffmpeg (system)',
    version: app.getVersion(),
    bundled: fileExists(path.join(BIN_DIR, 'yt-dlp')),
    gpu: (() => {
      try {
        const status = app.getGPUFeatureStatus();
        return { videoDecode: status.video_decode, compositing: status.gpu_compositing };
      } catch { return null; }
    })(),
  }));

  ipcMain.handle('settings:set', async (_e, patch) => {
    let torWanted = null;
    if (patch && typeof patch === 'object') {
      if (typeof patch.outputDir === 'string' && patch.outputDir.trim()) settings.outputDir = patch.outputDir.trim();
      if (typeof patch.quality === 'string') settings.quality = patch.quality;
      if (typeof patch.autoSniff === 'boolean') settings.autoSniff = patch.autoSniff;
      if (typeof patch.autoCleanPlayer === 'boolean') settings.autoCleanPlayer = patch.autoCleanPlayer;
      if (Array.isArray(patch.autoCleanExcluded)) {
        settings.autoCleanExcluded = cleanHostList(patch.autoCleanExcluded, MAX_EXCLUDED_SITES);
      }
      if (Array.isArray(patch.blockedHosts)) {
        settings.blockedHosts = cleanHostList(patch.blockedHosts, MAX_BLOCKED_HOSTS);
      }
      if (typeof patch.adblock === 'boolean') {
        settings.adblock = patch.adblock;
        adblockState.enabled = patch.adblock;
        if (!patch.adblock) adblockState.blocked = 0;
        pushAdblockStats();
      }
      if (typeof patch.splitRecordings === 'boolean') settings.splitRecordings = patch.splitRecordings;
      if (typeof patch.recordFormat === 'string' && RECORD_FORMATS.includes(patch.recordFormat)) {
        settings.recordFormat = patch.recordFormat;
      }
      if (typeof patch.recordAutoStop === 'boolean') settings.recordAutoStop = patch.recordAutoStop;
      if (RECORD_SILENCE_OPTIONS.includes(Number(patch.recordSilenceStop))) {
        settings.recordSilenceStop = Number(patch.recordSilenceStop);
      }
      if (typeof patch.updateCheck === 'boolean') settings.updateCheck = patch.updateCheck;
      if (typeof patch.recordHistory === 'boolean') {
        settings.recordHistory = patch.recordHistory;
      }
      if (HISTORY_RETENTION_OPTIONS.includes(Number(patch.historyRetentionDays))) {
        settings.historyRetentionDays = Number(patch.historyRetentionDays);
      }
      if (typeof patch.hardwareAcceleration === 'boolean') {
        settings.hardwareAcceleration = patch.hardwareAcceleration;
      }
      if (typeof patch.torEnabled === 'boolean') torWanted = patch.torEnabled;
      if (patch.lang === 'ar' || patch.lang === 'en') settings.lang = patch.lang;
      saveSettings();
      if (Object.prototype.hasOwnProperty.call(patch, 'historyRetentionDays')) {
        pruneBrowseHistory();
      }
      try { fs.mkdirSync(settings.outputDir, { recursive: true }); } catch { /* ignore */ }
    }
    if (torWanted !== null) await setTorEnabled(torWanted);
    return true;
  });

  ipcMain.handle('tor:status', () => torViewState());
  ipcMain.handle('tor:retry', () => retryTor());

  ipcMain.handle('dialog:choose-folder', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: t('dialog.chooseFolder'),
      defaultPath: settings.outputDir,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths[0]) return { ok: false };
    settings.outputDir = res.filePaths[0];
    saveSettings();
    return { ok: true, dir: settings.outputDir };
  });

  /* ------------------------------ Updates ------------------------------ */

  ipcMain.handle('update:state', () => updateViewState());
  ipcMain.handle('update:check', () => checkForUpdates());
  ipcMain.handle('update:download', () => downloadUpdate());
}

/* ============================== Self-test modes ============================== */

async function runSelfTest(fileUrl) {
  attachSniffer();
  const win = new BrowserWindow({
    width: 1000, height: 700, show: false,
    webPreferences: { partition: PARTITION, sandbox: false, backgroundThrottling: false },
  });

  await win.loadFile(path.join(APP_ROOT, 'test', 'selftest.html'));
  await new Promise((r) => setTimeout(r, 14000));

  let probe = {};
  try {
    probe = await win.webContents.executeJavaScript('window.__probe ? window.__probe() : {}');
  } catch (e) { probe = { error: String(e) }; }

  const found = [...streams.values()].map((s) => ({ kind: s.kind, host: s.host, url: s.url.slice(0, 120) }));
  const hls = found.filter((s) => s.kind === 'hls');
  const result = {
    ok: hls.length > 0 && probe.playing === true,
    streams: found,
    segments: stats.segments,
    probe,
  };
  console.log('SELFTEST_RESULT:' + JSON.stringify(result));
  win.destroy();
  app.exit(result.ok ? 0 : 1);
}

/** Hidden sniffing check for HLS masters with a separate audio group. */
async function runAudioGroupTest() {
  attachSniffer();
  settings.autoSniff = true;
  let server = null;
  let win = null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    const http = require('node:http');
    const port = await new Promise((resolve) => {
      server = http.createServer((req, res) => {
        const reqUrl = new URL(req.url, 'http://127.0.0.1');
        if (reqUrl.pathname === '/page.html') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html><title>Hidden audio group test</title><script>
            (async () => {
              await fetch('/hls/master.m3u8').catch(() => {});
              await fetch('/hls/audio/track-1/audio.m3u8').catch(() => {});
            })();
          </script>`);
          return;
        }
        if (reqUrl.pathname === '/hls/master.m3u8') {
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
          res.end(['#EXTM3U', '#EXT-X-VERSION:4',
            '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Default",LANGUAGE="und",AUTOSELECT=YES,DEFAULT=YES,URI="audio/track-1/audio.m3u8"',
            '#EXT-X-STREAM-INF:BANDWIDTH=1247150,RESOLUTION=1280x720,AUDIO="audio"',
            'video/video.m3u8', ''].join('\n'));
          return;
        }
        if (/\.m3u8$/.test(reqUrl.pathname)) {
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
          res.end(['#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXTINF:10,', 'segment.ts', '#EXT-X-ENDLIST', ''].join('\n'));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
    const page = `http://127.0.0.1:${port}/page.html`;
    win = new BrowserWindow({
      width: 900, height: 600, show: false,
      webPreferences: { partition: PARTITION, sandbox: false, backgroundThrottling: false },
    });
    await win.loadURL(page);
    const deadline = Date.now() + 10000;
    let result = null;
    while (Date.now() < deadline) {
      await sleep(250);
      const testStreams = [...streams.values()].filter((s) => s.pageUrl === page);
      const master = testStreams.find((s) => s.kind === 'hls' && s.variants > 0);
      const audio = testStreams.find((s) => s.kind === 'hls' && /\/audio\/track-1\/audio\.m3u8$/.test(s.url));
      if (master && audio) {
        const visible = testStreams.filter((s) => !s.hidden);
        result = {
          ok: master.variants === 1 && !master.hidden
            && audio.hidden === true && audio.parentId === master.id
            && visible.length === 1 && visible[0].id === master.id,
          master: { id: master.id, variants: master.variants, hidden: master.hidden },
          audio: { hidden: audio.hidden, parentMatched: audio.parentId === master.id },
          total: testStreams.length,
          visible: visible.map((s) => s.id),
        };
        break;
      }
    }
    if (!result) {
      result = {
        ok: false,
        error: 'The master/audio cards did not settle',
        streams: [...streams.values()].filter((s) => s.pageUrl === page)
          .map((s) => ({ kind: s.kind, hidden: s.hidden, variants: s.variants, url: s.url.slice(0, 160) })),
      };
    }
    console.log('AUDIO_GROUP_RESULT:' + JSON.stringify(result));
    try { win.destroy(); } catch { /* ignore */ }
    try { if (server && server.closeAllConnections) server.closeAllConnections(); } catch { /* ignore */ }
    try { if (server) server.close(); } catch { /* ignore */ }
    app.exit(result.ok ? 0 : 1);
  } catch (e) {
    console.log('AUDIO_GROUP_RESULT:' + JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
    try { if (win) win.destroy(); } catch { /* ignore */ }
    try { if (server && server.closeAllConnections) server.closeAllConnections(); } catch { /* ignore */ }
    try { if (server) server.close(); } catch { /* ignore */ }
    app.exit(1);
  }
}

/** Hidden policy check for fullscreen permissions; creates no windows. */
function runFullscreenPolicyTest() {
  const player = `file://${path.join(UI_DIR, 'player.html')}`;
  const index = `file://${path.join(UI_DIR, 'index.html')}`;
  const cases = [
    { name: 'site-https-webview', url: 'https://example.com/watch', type: 'webview', expected: true },
    { name: 'site-http-webview', url: 'http://example.com/watch', type: 'webview', expected: true },
    { name: 'site-https-window', url: 'https://example.com/watch', type: 'window', expected: true },
    { name: 'clean-player-window', url: player, type: 'window', expected: true },
    { name: 'clean-player-webview', url: player, type: 'webview', expected: true },
    { name: 'app-ui-window', url: index, type: 'window', expected: false },
    { name: 'other-file-window', url: 'file:///tmp/other.html', type: 'window', expected: false },
    { name: 'blob-webview', url: 'blob:https://example.com/frame', type: 'webview', expected: true },
    { name: 'empty-window', url: '', type: 'window', expected: false },
  ].map((entry) => ({ ...entry, allowed: isFullscreenAllowed(entry.url, entry.type) }));
  const ok = cases.every((entry) => entry.expected === entry.allowed);
  console.log('FULLSCREEN_POLICY_RESULT:' + JSON.stringify({ ok, cases }));
  app.exit(ok ? 0 : 1);
}

/** Hidden end-to-end check for recording auto-stop; the window never shows. */
async function runRecordStopTest() {
  attachSniffer();
  const http = require('node:http');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const outDir = fs.mkdtempSync(path.join(app.getPath('temp'), 'dave-recordtest-'));
  settings.outputDir = outDir;
  settings.lang = 'en';
  settings.recordAutoStop = true;
  settings.recordSilenceStop = 0;
  let server = null;
  let result = { ok: false };
  const wav = (seconds) => {
    const rate = 16000;
    const count = Math.round(seconds * rate);
    const buf = Buffer.alloc(44 + count * 2);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + count * 2, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(rate, 24);
    buf.writeUInt32LE(rate * 2, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(count * 2, 40);
    return buf;
  };
  try {
    const shortAudio = wav(2);
    const longAudio = wav(14);
    const serve = (req, res, data) => {
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      let start = 0;
      let end = data.length - 1;
      let status = 200;
      const headers = { 'content-type': 'audio/wav', 'accept-ranges': 'bytes' };
      if (m) {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), data.length - 1) : data.length - 1;
        if (!Number.isFinite(start) || start < 0 || start > end) { res.writeHead(416); res.end(); return; }
        status = 206;
        headers['content-range'] = `bytes ${start}-${end}/${data.length}`;
      }
      headers['content-length'] = end - start + 1;
      res.writeHead(status, headers);
      if (req.method === 'HEAD') { res.end(); return; }
      res.end(data.subarray(start, end + 1));
    };
    const port = await new Promise((resolve) => {
      server = http.createServer((req, res) => {
        const reqUrl = new URL(req.url, 'http://127.0.0.1');
        if (reqUrl.pathname === '/short.wav') { serve(req, res, shortAudio); return; }
        if (reqUrl.pathname === '/long.wav') { serve(req, res, longAudio); return; }
        if (reqUrl.pathname === '/short.html' || reqUrl.pathname === '/long.html') {
          const file = reqUrl.pathname === '/short.html' ? '/short.wav' : '/long.wav';
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html><meta charset="utf-8"><title>Record ${file.slice(1)}</title><audio id="a" src="${file}" preload="auto"></audio>`);
          return;
        }
        res.writeHead(404);
        res.end();
      });
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
    const base = `http://127.0.0.1:${port}`;
    createWindow({ hidden: true });
    const main = mainWindow;
    const wait = async (ms) => new Promise((r) => setTimeout(r, ms));
    const rendererEval = (code, gesture = false) => main.webContents.executeJavaScript(code, gesture);
    const waitUi = async (code, timeout = 20000) => {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        try { if (await rendererEval(code)) return true; } catch { /* ignore */ }
        await wait(250);
      }
      return false;
    };
    const viewReady = await waitUi('Boolean(document.getElementById("view"))');
    if (!viewReady) throw new Error('UI did not create a view');
    const guestFor = (url) => webContents.getAllWebContents().find((w) => {
      if (w.getType() !== 'webview') return false;
      try { return w.getURL().startsWith(url); } catch { return false; }
    });
    const go = async (pageUrl) => {
      await rendererEval('document.getElementById("view").loadURL(' + JSON.stringify(pageUrl) + '); true', true);
      let guest = null;
      for (let i = 0; i < 80 && !guest; i += 1) {
        await wait(250);
        guest = guestFor(pageUrl);
      }
      if (!guest) throw new Error('Guest did not load');
      let audioReady = false;
      for (let i = 0; i < 80 && !audioReady; i += 1) {
        try {
          audioReady = await guest.executeJavaScript(
            'Boolean(document.getElementById("a") && document.getElementById("a").readyState >= 2)'
          );
        } catch { /* ignore */ }
        if (!audioReady) await wait(200);
      }
      if (!audioReady) throw new Error('Audio did not load');
      return guest;
    };
    const startRecording = async (guest) => {
      await rendererEval('document.getElementById("btn-record").click(); true', true);
      for (let i = 0; i < 40; i += 1) {
        await wait(250);
        try {
          if (await guest.executeJavaScript(
            'Boolean(window.__bvRec && window.__bvRec.rec && window.__bvRec.rec.state === "recording")'
          )) return true;
        } catch { /* ignore */ }
      }
      return false;
    };
    const play = async (guest) => guest.executeJavaScript(`(async () => {
      const a = document.getElementById('a');
      a.volume = 0;
      a.currentTime = 0;
      try { await a.play(); return 'playing'; } catch (e) { return String(e); }
    })()`, true);
    const readState = async () => JSON.parse(await rendererEval(`JSON.stringify({
      recording: document.getElementById('btn-record').classList.contains('recording'),
      label: document.getElementById('btn-record').querySelector('b').getAttribute('data-i18n'),
      toasts: [...document.querySelectorAll('.toast')].map((el) => el.textContent || ''),
    })`));
    const waitStopped = async (expected, timeout = 18000) => {
      const started = Date.now();
      let last = null;
      while (Date.now() - started < timeout) {
        await wait(250);
        try { last = await readState(); } catch { continue; }
        if (!last.recording) {
          await wait(350);
          let after = last;
          try { after = await readState(); } catch { /* ignore */ }
          return {
            stopped: true,
            elapsedMs: Date.now() - started,
            toast: after.toasts.some((text) => text.includes(expected)),
            toasts: after.toasts,
            label: after.label,
          };
        }
      }
      return { stopped: false, elapsedMs: Date.now() - started, last };
    };
    const smartGuest = await go(`${base}/short.html`);
    const smartStarted = await startRecording(smartGuest);
    const smartPlay = smartStarted ? await play(smartGuest) : 'not started';
    const smartStop = smartStarted
      ? await waitStopped(LOCALES.en['record.autoEnded'])
      : { stopped: false, error: 'Recording did not start' };
    result.smart = { started: smartStarted, play: smartPlay, ...smartStop };
    await wait(1200);

    await rendererEval('document.getElementById("btn-settings").click(); true', true);
    await waitUi('!document.getElementById("settings-modal").classList.contains("hidden")', 5000);
    const defaults = JSON.parse(await rendererEval(`JSON.stringify({
      autoStop: document.getElementById('record-auto-stop').checked,
      silence: document.getElementById('record-silence-stop').value,
    })`));
    await rendererEval(`(() => {
      const auto = document.getElementById('record-auto-stop');
      auto.checked = false;
      auto.dispatchEvent(new Event('change', { bubbles: true }));
      const silence = document.getElementById('record-silence-stop');
      silence.value = '10';
      silence.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`, true);
    await wait(600);
    const saved = JSON.parse(await rendererEval(
      'window.blobVideo.getSettings().then((s) => JSON.stringify({ autoStop: s.recordAutoStop, silence: s.recordSilenceStop }))'
    ));
    await rendererEval('document.getElementById("settings-done").click(); true', true);
    await wait(400);
    result.defaults = defaults;
    result.saved = saved;

    const silenceGuest = await go(`${base}/long.html`);
    const silenceStarted = await startRecording(silenceGuest);
    const silencePlay = silenceStarted ? await play(silenceGuest) : 'not started';
    const silenceStop = silenceStarted
      ? await waitStopped(LOCALES.en['record.autoSilence'], 18000)
      : { stopped: false, error: 'Recording did not start' };
    result.silence = { started: silenceStarted, play: silencePlay, ...silenceStop };
    result.ok = smartStarted && smartStop.stopped === true && smartStop.toast === true
      && defaults.autoStop === true && defaults.silence === '0'
      && saved.autoStop === false && saved.silence === 10
      && silenceStarted && silenceStop.stopped === true && silenceStop.toast === true;
    await wait(1500);
    console.log('RECORD_STOP_TEST_RESULT:' + JSON.stringify(result));
    try { if (server && server.closeAllConnections) server.closeAllConnections(); } catch { /* ignore */ }
    try { if (server) server.close(); } catch { /* ignore */ }
    app.exit(result.ok ? 0 : 1);
  } catch (e) {
    result.error = String((e && e.stack) || e);
    try { if (server && server.closeAllConnections) server.closeAllConnections(); } catch { /* ignore */ }
    try { if (server) server.close(); } catch { /* ignore */ }
    console.log('RECORD_STOP_TEST_RESULT:' + JSON.stringify(result));
    app.exit(1);
  }
}

/** Hidden end-to-end check for the Tor connection; the window never shows. */
async function runTorTest() {
  attachSniffer();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const outDir = fs.mkdtempSync(path.join(app.getPath('temp'), 'dave-tortest-'));
  settings.outputDir = outDir;
  settings.lang = 'en';
  settings.updateCheck = false;
  settings.torEnabled = true;
  syncTorComponents();
  saveSettings();

  const browserSes = session.fromPartition(PARTITION);
  const mediaSes = session.fromPartition('bv-proxy');
  const result = {
    ok: false,
    startupGate: {},
    ui: {},
    network: {},
    proxy: {},
    webrtc: {},
    args: {},
    dns: {},
    components: {},
    disable: {},
    runtime: {},
  };
  let mockSocks = null;

  const torPersisted = () => {
    try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')).torEnabled === true; } catch { return null; }
  };
  const componentUpdates = () => {
    try { return components && typeof components.updatesEnabled === 'boolean' ? components.updatesEnabled : null; } catch { return null; }
  };
  const resolveProxies = async () => ({
    browser: await browserSes.resolveProxy('https://example.com'),
    media: await mediaSes.resolveProxy('https://example.com'),
    app: await session.defaultSession.resolveProxy('https://example.com'),
  });
  const readWebrtc = () => {
    const list = [];
    for (const wc of webContents.getAllWebContents()) {
      let policy = '';
      try { policy = wc.getWebRTCIPHandlingPolicy(); } catch { /* ignore */ }
      list.push({ type: wc.getType(), policy });
    }
    return {
      list,
      allDisabled: list.length > 0 && list.every((item) => item.policy === 'disable_non_proxied_udp'),
      allDefault: list.length > 0 && list.every((item) => item.policy === 'default'),
    };
  };
  const readArgs = () => {
    const args = baseArgs();
    const index = args.indexOf('--proxy');
    const proxy = index >= 0 ? args[index + 1] : '';
    const expected = settings.torEnabled ? `socks5h://127.0.0.1:${torPort || 1}` : '';
    return {
      hasProxy: index >= 0,
      ok: settings.torEnabled ? Boolean(torPort) && proxy === expected : index < 0,
    };
  };
  const fetchCheck = async (fetcher) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 30000);
    try {
      const res = await fetcher('https://check.torproject.org/api/ip', { signal: ctl.signal });
      const body = await res.text();
      let data = null;
      try { data = JSON.parse(body); } catch { /* ignore */ }
      return {
        ok: Boolean(res.ok && data && data.IsTor === true),
        isTor: Boolean(data && data.IsTor),
        status: res.status,
      };
    } catch (e) {
      return { ok: false, isTor: false, error: String((e && e.message) || e).slice(0, 180) };
    } finally {
      clearTimeout(timer);
    }
  };
  const waitFor = async (predicate, timeout, label) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      try { if (await predicate()) return true; } catch { /* ignore */ }
      await sleep(200);
    }
    throw new Error(`Timed out waiting for ${label}`);
  };
  const waitForConnected = async (timeout = 130000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (torState.state === 'connected') return true;
      if (torState.state === 'error') {
        throw new Error(`Tor error: ${torState.errorCode} ${torState.errorDetail}`.slice(0, 400));
      }
      await sleep(200);
    }
    throw new Error('Tor did not connect in time');
  };
  const startSocksMock = () => new Promise((resolve, reject) => {
    let seen = '';
    const server = nodeNet.createServer((socket) => {
      let buf = Buffer.alloc(0);
      let stage = 0;
      const fail = () => { try { socket.destroy(); } catch { /* ignore */ } };
      socket.on('error', fail);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        let progressed = true;
        while (progressed && !socket.destroyed) {
          progressed = false;
          if (stage === 0) {
            if (buf.length < 2) continue;
            if (buf[0] !== 5) return fail();
            const n = buf[1];
            if (buf.length < 2 + n) continue;
            buf = buf.subarray(2 + n);
            socket.write(Buffer.from([5, 0]));
            stage = 1;
            progressed = true;
          } else if (stage === 1) {
            if (buf.length < 5) continue;
            if (buf[0] !== 5) return fail();
            const atyp = buf[3];
            let need = 0;
            if (atyp === 1) need = 4 + 4 + 2;
            else if (atyp === 3) need = 4 + 1 + buf[4] + 2;
            else if (atyp === 4) need = 4 + 16 + 2;
            else return fail();
            if (buf.length < need) continue;
            if (atyp === 3) {
              const len = buf[4];
              seen = buf.subarray(5, 5 + len).toString('utf8');
            } else {
              seen = `ATYP_${atyp}`;
            }
            buf = buf.subarray(need);
            socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
            stage = 2;
            progressed = true;
          } else if (stage === 2) {
            if (!buf.includes(Buffer.from('\r\n\r\n'))) continue;
            socket.write('HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
            socket.end();
            stage = 3;
            progressed = true;
          }
        }
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen: () => seen }));
  });
  const runDnsCheck = async () => {
    const mock = await startSocksMock();
    mockSocks = mock;
    try {
      const ses = session.fromPartition('dave-dns-check');
      await ses.setProxy({ mode: 'fixed_servers', proxyRules: `socks5://127.0.0.1:${mock.port}` });
      await sleep(250);
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 15000);
      try {
        const res = await ses.fetch('http://tor-dns-check.invalid/', { signal: ctl.signal });
        await sleep(200);
        const seen = mock.seen();
        return {
          ok: res.status === 204 && seen.toLowerCase() === 'tor-dns-check.invalid',
          remote: seen.toLowerCase() === 'tor-dns-check.invalid',
          seen,
          status: res.status,
        };
      } finally {
        clearTimeout(timer);
      }
    } finally {
      try { if (mock.server.closeAllConnections) mock.server.closeAllConnections(); } catch { /* ignore */ }
      try { mock.server.close(); } catch { /* ignore */ }
      mockSocks = null;
    }
  };

  let main = null;
  let rendererEval = null;
  let waitUi = null;
  let readUi = null;
  const toggleTor = async (checked) => {
    await rendererEval(`(() => {
      const el = document.getElementById('tor-toggle');
      el.checked = ${checked ? 'true' : 'false'};
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`, true);
  };

  try {
    createWindow({ hidden: true });
    main = mainWindow;
    result.windowHidden = !main.isVisible();
    rendererEval = (code, gesture = false) => main.webContents.executeJavaScript(code, gesture);
    waitUi = async (code, timeout = 30000) => {
      const started = Date.now();
      while (Date.now() - started < timeout) {
        try {
          if (!main.isDestroyed() && await rendererEval(code)) return true;
        } catch { /* ignore */ }
        await sleep(200);
      }
      return false;
    };
    readUi = async () => JSON.parse(await rendererEval(`JSON.stringify({
      gateHidden: document.getElementById('tor-gate').classList.contains('hidden'),
      gateTitle: document.getElementById('tor-gate-title').textContent,
      gateOffHidden: document.getElementById('tor-gate-off').classList.contains('hidden'),
      gateRetryHidden: document.getElementById('tor-gate-retry').classList.contains('hidden'),
      chipVisible: !document.getElementById('btn-tor').classList.contains('hidden'),
      toggleChecked: document.getElementById('tor-toggle').checked,
      toggleDisabled: document.getElementById('tor-toggle').disabled,
      status: document.getElementById('tor-status-text').textContent,
      retryHidden: document.getElementById('tor-retry').classList.contains('hidden'),
      settingsOpen: !document.getElementById('settings-modal').classList.contains('hidden'),
      tabs: document.querySelectorAll('#tab-list .tab').length,
    })`));

    const gateVisible = await waitUi('Boolean(document.getElementById("tor-gate") && !document.getElementById("tor-gate").classList.contains("hidden"))', 30000);
    const gateUi = await readUi();
    result.startupGate.visible = gateVisible;
    result.startupGate.gateUi = gateUi;
    if (!gateVisible) throw new Error('Tor startup gate did not appear');

    await enqueueTor(() => startTorEngine());
    await waitForConnected();
    result.startupGate.connected = true;
    result.startupGate.gateClosed = await waitUi('document.getElementById("tor-gate").classList.contains("hidden")', 15000);
    result.startupGate.tabsRestored = await waitUi('document.querySelectorAll("#tab-list .tab").length > 0', 20000);
    try {
      result.startupGate.guest = await waitFor(
        () => webContents.getAllWebContents().some((wc) => wc.getType() === 'webview'), 15000, 'webview'
      );
    } catch (e) {
      result.startupGate.guest = false;
      result.startupGate.guestError = String((e && e.message) || e);
    }
    await sleep(400);
    result.ui.connected = await readUi();
    result.args.enabled = readArgs();
    result.settingsEnabled = torPersisted();
    result.components.enabled = componentUpdates();

    await rendererEval('document.getElementById("btn-settings").click(); true', true);
    result.ui.settingsOpen = await waitUi('!document.getElementById("settings-modal").classList.contains("hidden")', 10000);
    if (result.ui.settingsOpen) {
      await sleep(250);
      result.ui.settings = await readUi();
    }

    result.proxy.enabled = await resolveProxies();
    result.webrtc.enabled = readWebrtc();

    result.network.browser = await fetchCheck((url, init) => browserSes.fetch(url, init));
    await sleep(250);
    result.network.media = await fetchCheck((url, init) => mediaSes.fetch(url, init));
    await sleep(250);
    result.network.app = await fetchCheck((url, init) => net.fetch(url, init));

    try {
      result.dns = await runDnsCheck();
    } catch (e) {
      result.dns = { ok: false, error: String((e && e.message) || e).slice(0, 200) };
    }

    await toggleTor(false);
    result.disable.off = await waitFor(() => !settings.torEnabled && torState.state === 'off' && !torProc, 25000, 'Tor off');
    await sleep(350);
    result.disable.proxy = await resolveProxies();
    result.disable.webrtc = readWebrtc();
    result.disable.args = readArgs();
    result.disable.settingsFile = torPersisted();
    result.disable.procStopped = torProc === null;
    result.disable.components = componentUpdates();
    result.disable.ui = await readUi();

    await toggleTor(true);
    await waitFor(
      () => settings.torEnabled && ['starting', 'connecting', 'connected'].includes(torState.state),
      10000, 'Tor to start again'
    );
    await waitForConnected();
    result.runtime.connected = true;
    result.runtime.uiOk = await waitUi(
      'document.getElementById("tor-status-text").textContent === ' + JSON.stringify(LOCALES.en['tor.statusConnected']),
      10000
    );
    await sleep(350);
    result.runtime.proxy = await resolveProxies();
    result.runtime.webrtc = readWebrtc();
    result.runtime.args = readArgs();
    result.runtime.settingsFile = torPersisted();
    result.runtime.components = componentUpdates();
    result.runtime.network = await fetchCheck((url, init) => browserSes.fetch(url, init));
    result.runtime.ui = await readUi();

    await toggleTor(false);
    result.runtime.finalOff = await waitFor(() => !settings.torEnabled && torState.state === 'off' && !torProc, 25000, 'final Tor off');
    await sleep(350);
    result.runtime.finalUi = await readUi();
    result.runtime.finalSettingsFile = torPersisted();
    result.runtime.finalProxy = await resolveProxies();
    result.runtime.finalWebrtc = readWebrtc();

    const netOk = (sample) => Boolean(sample && sample.ok && sample.isTor === true);
    const socksOn = (proxy) => ['browser', 'media', 'app'].every((key) => /socks5/i.test(String((proxy || {})[key] || '')));
    const direct = (proxy) => ['browser', 'media', 'app'].every((key) => /\bDIRECT\b/i.test(String((proxy || {})[key] || '')));
    const compOff = (value) => value === null || value === false;
    const compOn = (value) => value === null || value === true;
    const checks = {
      windowHidden: result.windowHidden === true,
      gateVisible,
      gateLoading: gateUi.gateTitle === LOCALES.en['tor.gateTitle']
        && gateUi.gateOffHidden === false && gateUi.gateRetryHidden === true,
      tabsBlockedByGate: gateUi.tabs === 0,
      gateClosed: result.startupGate.gateClosed === true,
      tabsRestored: result.startupGate.tabsRestored === true,
      guestReady: result.startupGate.guest === true,
      connectedUi: result.ui.connected.gateHidden === true
        && result.ui.connected.chipVisible === true
        && result.ui.connected.toggleChecked === true
        && result.ui.connected.status === LOCALES.en['tor.statusConnected'],
      settingsOpened: result.ui.settingsOpen === true,
      settingsConnectedUi: Boolean(result.ui.settings)
        && result.ui.settings.toggleChecked === true
        && result.ui.settings.status === LOCALES.en['tor.statusConnected']
        && result.ui.settings.retryHidden === true,
      networkThroughTor: netOk(result.network.browser) && netOk(result.network.media) && netOk(result.network.app),
      proxyApplied: socksOn(result.proxy.enabled),
      webrtcBlocked: result.webrtc.enabled.allDisabled === true,
      ytdlpProxy: result.args.enabled.ok === true,
      remoteDns: result.dns.ok === true && result.dns.remote === true,
      settingsPersistedOn: result.settingsEnabled === true,
      componentsOff: compOff(result.components.enabled),
      disabled: result.disable.off === true && result.disable.procStopped === true,
      proxyCleared: direct(result.disable.proxy),
      webrtcRestored: result.disable.webrtc.allDefault === true,
      ytdlpDirect: result.disable.args.ok === true,
      settingsPersistedOff: result.disable.settingsFile === false,
      disableUi: result.disable.ui.gateHidden === true
        && result.disable.ui.chipVisible === false
        && result.disable.ui.toggleChecked === false
        && result.disable.ui.status === LOCALES.en['tor.statusOff'],
      componentsOn: compOn(result.disable.components),
      runtimeStarted: result.runtime.connected === true && result.runtime.settingsFile === true,
      runtimeUi: result.runtime.uiOk === true
        && result.runtime.ui.chipVisible === true
        && result.runtime.ui.toggleChecked === true
        && result.runtime.ui.status === LOCALES.en['tor.statusConnected'],
      runtimeProxy: socksOn(result.runtime.proxy),
      runtimeWebrtc: result.runtime.webrtc.allDisabled === true,
      runtimeYtdlp: result.runtime.args.ok === true,
      runtimeNetwork: netOk(result.runtime.network),
      runtimeComponentsOff: compOff(result.runtime.components),
      finalOff: result.runtime.finalOff === true && result.runtime.finalSettingsFile === false,
      finalUi: result.runtime.finalUi.gateHidden === true
        && result.runtime.finalUi.chipVisible === false
        && result.runtime.finalUi.toggleChecked === false
        && result.runtime.finalUi.status === LOCALES.en['tor.statusOff'],
      finalProxy: direct(result.runtime.finalProxy),
      finalWebrtc: result.runtime.finalWebrtc.allDefault === true,
    };
    result.checks = checks;
    result.ok = Object.values(checks).every(Boolean);
  } catch (e) {
    result.error = String((e && e.message) || e).slice(0, 1000);
    result.tor = {
      state: torState.state,
      errorCode: torState.errorCode,
      errorDetail: String(torState.errorDetail || '').slice(0, 300),
    };
    result.ok = false;
    try { if (readUi) result.ui.failure = await readUi(); } catch { /* ignore */ }
  } finally {
    if (settings.torEnabled) {
      try { await setTorEnabled(false); } catch { /* ignore */ }
    }
    if (mockSocks) {
      try { if (mockSocks.server.closeAllConnections) mockSocks.server.closeAllConnections(); } catch { /* ignore */ }
      try { mockSocks.server.close(); } catch { /* ignore */ }
      mockSocks = null;
    }
    try { fs.rmSync(outDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log('TOR_TEST_RESULT:' + JSON.stringify(result));
  app.exit(result.ok ? 0 : 1);
}

async function runScreenshot(outPath) {
  attachSniffer();
  createWindow();
  await new Promise((r) => setTimeout(r, 2500));

  const shotPlayer = process.argv.includes('--shot-player');
  const demoPage = shotPlayer
    ? 'file://' + path.join(UI_DIR, 'player.html')
      + '?src=' + encodeURIComponent('https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8')
      + '&type=hls&ref=' + encodeURIComponent('https://example.com/')
      + '&title=' + encodeURIComponent('Demo video — clean view')
      + '&key=' + encodeURIComponent('demo-player-' + Date.now())
      + '&t=' + MEDIA_TOKEN
    : 'file://' + path.join(APP_ROOT, 'test', 'selftest.html');

  const shotStart = process.argv.includes('--shot-start');
  if (!shotStart) {
    try {
      await mainWindow.webContents.executeJavaScript(
        `document.getElementById('view').loadURL(${JSON.stringify(demoPage)})`
      );
    } catch { /* ignore */ }
  }
  if (shotStart) await new Promise((r) => setTimeout(r, 1500));

  await new Promise((r) => setTimeout(r, 9000));

  const navArg = process.argv.find((a) => a.startsWith('--shot-nav='));
  if (navArg) {
    try {
      await mainWindow.webContents.executeJavaScript(
        `document.getElementById('view').loadURL(${JSON.stringify(navArg.slice('--shot-nav='.length))})`
      );
    } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 3500));
  }

  if (process.argv.includes('--shot-settings')) {
    try {
      await mainWindow.webContents.executeJavaScript("document.getElementById('btn-settings').click(); true");
      await new Promise((r) => setTimeout(r, 1800));
    } catch { /* ignore */ }
  }

  if (process.argv.includes('--shot-guide')) {
    try {
      await mainWindow.webContents.executeJavaScript("document.getElementById('btn-help').click(); true");
      await new Promise((r) => setTimeout(r, 1200));
    } catch { /* ignore */ }
  }

  if (shotPlayer) {
    // Player screenshot: pause the video briefly so the title bar shows
    try {
      const shotGuest = webContents.getAllWebContents().find((w) => w.getType() === 'webview');
      if (shotGuest) await shotGuest.executeJavaScript('const v=document.querySelector("video"); v && v.pause(); true');
    } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 700));
  }
  await new Promise((r) => setTimeout(r, 6000));

  // Screenshots show the settled UI; finish entry animations even when the
  // window is occluded and its animation clock has not advanced.
  try {
    await mainWindow.webContents.executeJavaScript(
      "document.getAnimations().forEach((a) => { try { a.finish(); } catch { /* ignore infinite animations */ } }); true"
    );
    await new Promise((r) => setTimeout(r, 300));
  } catch { /* ignore */ }

  if (process.env.BV_DEBUG === '1') {
    try {
      const dump = await mainWindow.webContents.executeJavaScript(
        "Array.from(document.querySelectorAll('select.quality')).map(s => ({dis: s.disabled, opts: Array.from(s.options).map(o => o.textContent), val: s.value}))"
      );
      console.log('SELECTS:' + JSON.stringify(dump));
    } catch (e) { console.log('SELECTS_ERR', String(e)); }
  }

  const img = await mainWindow.webContents.capturePage();
  await fsp.writeFile(outPath, img.toPNG());
  console.log('SHOT_OK:' + outPath);
  app.exit(0);
}

async function runDownloadTest(url) {
  attachSniffer();
  createWindow();
  await new Promise((r) => setTimeout(r, 1500));

  const titleArg = process.argv.find((a) => a.startsWith('--title='));
  const testTitle = titleArg ? titleArg.slice('--title='.length) : 'Download test';
  const { id } = await startDownload({ url, formatId: 'worst', title: testTitle });
  const deadline = Date.now() + 180000;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    const ev = dlEvents.get(id);
    if (ev && ['done', 'error', 'cancelled'].includes(ev.status)) {
      console.log('DL_RESULT:' + JSON.stringify(ev));
      app.exit(ev.status === 'done' ? 0 : 1);
      return;
    }
  }
  console.log('DL_RESULT:{"status":"timeout"}');
  app.exit(1);
}

async function runAdblockTest() {
  attachSniffer();
  createWindow();
  await new Promise((r) => setTimeout(r, 3500)); // wait for the engine to load

  const page = 'file://' + path.join(APP_ROOT, 'test', 'ads.html');
  try {
    await mainWindow.webContents.executeJavaScript(
      `document.getElementById('view').loadURL(${JSON.stringify(page)})`
    );
  } catch { /* ignore */ }

  await new Promise((r) => setTimeout(r, 6000));

  let media = null;
  try {
    const guest = webContents.getAllWebContents().find((w) => w.getType() === 'webview');
    if (guest) media = await guest.executeJavaScript('window.__media || null');
  } catch { /* ignore */ }

  const blockedBefore = adblockState.blocked;

  // Toolbar button test: must actually flip the state
  let toggled = null;
  try {
    await mainWindow.webContents.executeJavaScript("document.getElementById('btn-adblock').click()");
    await new Promise((r) => setTimeout(r, 400));
    toggled = adblockState.enabled;
    await mainWindow.webContents.executeJavaScript("document.getElementById('btn-adblock').click()");
    await new Promise((r) => setTimeout(r, 300));
  } catch { /* ignore */ }

  const result = {
    ok: blockedBefore >= 3 && String(media).startsWith('ok') && toggled === false,
    blocked: blockedBefore,
    engine: Boolean(adblockState.engine),
    reason: adblockState.reason,
    media,
    toggled,
  };
  console.log('ADBLOCK_RESULT:' + JSON.stringify(result));
  app.exit(result.ok ? 0 : 1);
}

async function runPersistTest() {
  attachSniffer();
  createWindow();
  await new Promise((r) => setTimeout(r, 2000));

  const view = (code, gesture = false) => mainWindow.webContents.executeJavaScript(code, gesture);
  const go = 'document.getElementById("view").loadURL(';

  await view(`${go}${JSON.stringify('file://' + path.join(APP_ROOT, 'test', 'selftest.html'))})`);
  await new Promise((r) => setTimeout(r, 10000));
  const before = streams.size;

  // Try opening an ad window from another site (with a user gesture so Chromium does not block it)
  const guest = webContents.getAllWebContents().find((w) => w.getType() === 'webview');
  if (guest) {
    try { await guest.executeJavaScript("window.open('https://ads.doubleclick.net/popunder','_blank')", true); } catch { /* ignore */ }
  }
  await new Promise((r) => setTimeout(r, 800));
  const popupCount = popupsBlocked;

  // Simulate an ad redirect: navigate to another page
  await view(`${go}${JSON.stringify('file://' + path.join(APP_ROOT, 'test', 'ads.html'))})`);
  await new Promise((r) => setTimeout(r, 4000));
  const after = streams.size;

  const result = { ok: before > 0 && after >= before && popupCount > 0, before, after, popups: popupCount };
  console.log('PERSIST_RESULT:' + JSON.stringify(result));
  app.exit(result.ok ? 0 : 1);
}

async function runPlayerTest() {
  attachSniffer();
  createWindow();
  await new Promise((r) => setTimeout(r, 2000));

  const streamUrl = process.env.BV_PLAYER_SRC || 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8';
  const playerType = process.env.BV_PLAYER_TYPE || 'hls';
  const playerRef = process.env.BV_PLAYER_REF || 'https://example.com/';
  const playerUrl = 'file://' + path.join(UI_DIR, 'player.html')
    + `?src=${encodeURIComponent(streamUrl)}&type=${encodeURIComponent(playerType)}&ref=${encodeURIComponent(playerRef)}`
    + `&title=${encodeURIComponent('Player test')}&key=${encodeURIComponent('player-test-' + Date.now())}&t=${MEDIA_TOKEN}`;

  await mainWindow.webContents.executeJavaScript(
    `document.getElementById('view').loadURL(${JSON.stringify(playerUrl)})`
  );
  await new Promise((r) => setTimeout(r, 12000));

  let probe = {};
  try {
    const guest = webContents.getAllWebContents().find((w) => w.getType() === 'webview');
    probe = await guest.executeJavaScript(`(async () => {
      const v = document.querySelector('video');
      if (!v) return { readyState: -1 };
      const before = { src: String(v.currentSrc).slice(0, 24), readyState: v.readyState };
      v.currentTime = 6;
      await new Promise((r) => setTimeout(r, 1500));
      return {
        ...before,
        playing: !v.paused && v.currentTime > 0,
        time: Math.round(v.currentTime * 10) / 10,
        width: v.videoWidth,
        height: v.videoHeight,
        duration: Math.round(v.duration),
        seekable: v.seekable.length ? Math.round(v.seekable.end(0)) : 0,
        errorCode: v.error ? v.error.code : 0,
        message: document.getElementById('msg').classList.contains('show')
          ? document.getElementById('msg-title').textContent : '',
      };
    })()`);
  } catch (e) { probe = { error: String(e) }; }

  const result = { ok: probe.playing === true && probe.width > 0, probe };
  console.log('PLAYER_RESULT:' + JSON.stringify(result));
  app.exit(result.ok ? 0 : 1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runUiTest() {
  attachSniffer();
  createWindow();
  await sleep(1800);
  const ui = (code) => mainWindow.webContents.executeJavaScript(code, true);

  const before = adblockState.enabled;
  await ui("document.getElementById('btn-adblock').click()");
  await sleep(900);
  const mid = adblockState.enabled;
  await ui("document.getElementById('btn-adblock').click()");
  await sleep(900);
  const after = adblockState.enabled;

  let cacheOk = null;
  try {
    cacheOk = await ui("window.blobVideo.clearCache({ cookies: false }).then(r => r.ok === true)");
  } catch { cacheOk = false; }

  const splitBefore = await ui("document.getElementById('btn-split-toggle').getAttribute('aria-pressed')");
  await ui("document.getElementById('btn-split-toggle').click()");
  await sleep(400);
  const splitMid = await ui("document.getElementById('btn-split-toggle').getAttribute('aria-pressed')");
  const splitMidSaved = await ui("window.blobVideo.getSettings().then(s => s.splitRecordings === true)");
  await ui("document.getElementById('btn-split-toggle').click()");
  await sleep(400);
  const splitAfter = await ui("document.getElementById('btn-split-toggle').getAttribute('aria-pressed')");
  const splitAfterSaved = await ui("window.blobVideo.getSettings().then(s => s.splitRecordings === " + (splitBefore === 'true' ? 'true' : 'false') + ")");
  const splitOk = splitBefore !== splitMid && splitAfter === splitBefore && splitMidSaved === (splitMid === 'true') && splitAfterSaved === true;

  const formatBefore = await ui("document.getElementById('record-format').value");
  await ui(`(() => { const s = document.getElementById('record-format'); s.value = 'mp3'; s.dispatchEvent(new Event('change')); return true; })()`);
  await sleep(400);
  const formatSaved = await ui("window.blobVideo.getSettings().then(s => s.recordFormat === 'mp3')");
  await ui(`(() => { const s = document.getElementById('record-format'); s.value = ${JSON.stringify(formatBefore)}; s.dispatchEvent(new Event('change')); return true; })()`);
  await sleep(400);
  const formatBack = await ui(`window.blobVideo.getSettings().then(s => s.recordFormat === ${JSON.stringify(formatBefore)})`);
  const formatOk = formatSaved === true && formatBack === true;

  await ui("document.getElementById('btn-settings').click()");
  await sleep(650);
  const settingsUi = JSON.parse(await ui(`window.blobVideo.getSettings().then((s) => JSON.stringify({
    recordHistory: s.recordHistory,
    historyRetentionDays: s.historyRetentionDays,
    hardwareAcceleration: s.hardwareAcceleration,
    domRecord: document.getElementById('record-history').checked,
    domRetention: document.getElementById('history-retention').value,
    domHardware: document.getElementById('hardware-acceleration').checked,
    gpu: s.gpu ? s.gpu.videoDecode : '',
    aboutGpu: document.getElementById('about-gpu').textContent,
  }))`));
  const recBefore = settingsUi.recordHistory !== false;
  const daysBefore = Number(settingsUi.historyRetentionDays) || 0;
  const hwBefore = settingsUi.hardwareAcceleration !== false;
  await ui("document.getElementById('record-history').click()");
  await sleep(450);
  const recAfter = await ui("window.blobVideo.getSettings().then((s) => s.recordHistory)");
  await ui("document.getElementById('record-history').click()");
  await sleep(450);
  const recBack = await ui("window.blobVideo.getSettings().then((s) => s.recordHistory)");
  const recOk = settingsUi.domRecord === recBefore && recAfter === !recBefore && recBack === recBefore;
  const daysTest = daysBefore === 30 ? 7 : 30;
  await ui(`(() => {
    const s = document.getElementById('history-retention');
    s.value = '${daysTest}';
    s.dispatchEvent(new Event('change'));
    return true;
  })()`);
  await sleep(450);
  const daysAfter = await ui("window.blobVideo.getSettings().then((s) => s.historyRetentionDays)");
  await ui(`(() => {
    const s = document.getElementById('history-retention');
    s.value = '${daysBefore}';
    s.dispatchEvent(new Event('change'));
    return true;
  })()`);
  await sleep(450);
  const daysBack = await ui("window.blobVideo.getSettings().then((s) => s.historyRetentionDays)");
  const retentionOk = settingsUi.domRetention === String(daysBefore)
    && daysAfter === daysTest && daysBack === daysBefore;
  await ui("document.getElementById('hardware-acceleration').click()");
  await sleep(450);
  const hwAfter = await ui("window.blobVideo.getSettings().then((s) => s.hardwareAcceleration)");
  await ui("document.getElementById('hardware-acceleration').click()");
  await sleep(450);
  const hwBack = await ui("window.blobVideo.getSettings().then((s) => s.hardwareAcceleration)");
  const hardwareOk = settingsUi.domHardware === hwBefore
    && hwAfter === !hwBefore && hwBack === hwBefore
    && Boolean(settingsUi.gpu) && settingsUi.aboutGpu !== '—';
  const settingsOk = recOk && retentionOk && hardwareOk;
  await ui("document.getElementById('settings-done').click(); true");
  await sleep(200);

  const hasCard = await ui("Boolean(document.querySelector('.card'))");
  const watchOk = hasCard ? await ui(`(async () => {
    const btn = document.querySelector('.card .btn.watch');
    if (!btn) return false;
    const view = document.getElementById('view');
    btn.click();
    await new Promise((r) => setTimeout(r, 1500));
    const activeBtn = document.querySelector('.card.clean-active .btn.watch');
    const activeLabel = activeBtn ? activeBtn.querySelector('span') : null;
    const activeIcon = activeBtn ? activeBtn.querySelector('use') : null;
    return view.getURL().includes('player.html')
      && /[?&]sid=/.test(view.getURL())
      && Boolean(activeBtn && activeBtn.disabled)
      && Boolean(activeLabel && activeLabel.getAttribute('data-i18n') === 'card.watchingClean')
      && Boolean(activeIcon && activeIcon.getAttribute('href') === '#i-check');
  })()`) : true;

  const sidebarOk = await ui("Boolean(document.getElementById('sidebar') && document.getElementById('stream-list') && document.getElementById('dl-list'))");

  const tabTest = {};
  try {
    const tabState = async () => JSON.parse(await ui(`JSON.stringify({
      count: document.querySelectorAll('#tab-list .tab').length,
      active: [...document.querySelectorAll('#tab-list .tab')].findIndex((el) => el.classList.contains('active')),
      labels: [...document.querySelectorAll('#tab-list .tab-title')].map((el) => el.textContent),
      url: document.getElementById('view') ? document.getElementById('view').getURL() : '',
    })`));
    const waitSession = async (count, timeout = 4000) => {
      const start = Date.now();
      let saved = readSessionTabs();
      while (Date.now() - start < timeout) {
        if (saved.tabs.length === count) return saved;
        await sleep(150);
        saved = readSessionTabs();
      }
      return saved;
    };
    const press = async (keyCode, modifiers = []) => {
      mainWindow.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
      mainWindow.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
      await sleep(650);
    };
    mainWindow.focus();
    mainWindow.webContents.focus();
    await sleep(150);
    tabTest.before = await tabState();
    await press('T', ['control']);
    tabTest.afterNew = await tabState();
    tabTest.sessionNew = await waitSession(tabTest.afterNew.count);
    tabTest.newOk = tabTest.afterNew.count === tabTest.before.count + 1
      && tabTest.afterNew.active === tabTest.afterNew.count - 1
      && tabTest.sessionNew.tabs.length === tabTest.afterNew.count
      && tabTest.sessionNew.active === tabTest.afterNew.active;
    if (tabTest.afterNew.count >= 2) {
      await press('Tab', ['control']);
      tabTest.afterNext = await tabState();
      await press('Tab', ['control', 'shift']);
      tabTest.afterPrev = await tabState();
      await press('1', ['control']);
      tabTest.afterFirst = await tabState();
      await press('2', ['control']);
      tabTest.afterSecond = await tabState();
      tabTest.switchOk = tabTest.afterNext.active === 0
        && tabTest.afterPrev.active === 1
        && tabTest.afterFirst.active === 0
        && tabTest.afterSecond.active === 1;
      if (tabTest.afterSecond.count >= 2) {
        await press('W', ['control']);
        tabTest.afterClose = await tabState();
        tabTest.sessionClose = await waitSession(tabTest.afterClose.count);
        tabTest.closeOk = tabTest.afterClose.count === tabTest.afterSecond.count - 1
          && tabTest.afterClose.active === 0
          && tabTest.sessionClose.tabs.length === tabTest.afterClose.count
          && tabTest.sessionClose.active === 0;
      }
    }
    for (let i = 0; i < 4; i += 1) {
      const current = await tabState();
      if (current.count <= 1) break;
      await ui(`(() => {
        const list = [...document.querySelectorAll('#tab-list .tab')];
        const last = list[list.length - 1];
        const close = last && last.querySelector('.tab-close');
        if (close) close.click();
        return true;
      })()`);
      await sleep(500);
    }
    let activeGuest = null;
    try {
      const guestId = await ui("document.getElementById('view') ? document.getElementById('view').getWebContentsId() : 0");
      activeGuest = guestId ? webContents.fromId(guestId) : null;
    } catch { /* ignore */ }
    tabTest.guestFound = Boolean(activeGuest);
    if (activeGuest) {
      mainWindow.focus();
      try { activeGuest.focus(); } catch { /* ignore */ }
      await sleep(150);
      activeGuest.sendInputEvent({ type: 'keyDown', keyCode: 'T', modifiers: ['control'] });
      activeGuest.sendInputEvent({ type: 'keyUp', keyCode: 'T', modifiers: ['control'] });
      await sleep(650);
      tabTest.guestAfterNew = await tabState();
      tabTest.guestOpen = tabTest.guestAfterNew.count === 2;
      if (tabTest.guestOpen) {
        mainWindow.focus();
        mainWindow.webContents.focus();
        await sleep(150);
        mainWindow.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'W', modifiers: ['control'] });
        mainWindow.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'W', modifiers: ['control'] });
        await sleep(650);
        tabTest.guestAfterClose = await tabState();
        tabTest.guestClose = tabTest.guestAfterClose.count === 1;
      }
    }
    tabTest.guestOk = Boolean(tabTest.guestFound && tabTest.guestOpen && tabTest.guestClose);
    for (let i = 0; i < 4; i += 1) {
      const current = await tabState();
      if (current.count <= 1) break;
      await ui(`(() => {
        const list = [...document.querySelectorAll('#tab-list .tab')];
        const last = list[list.length - 1];
        const close = last && last.querySelector('.tab-close');
        if (close) close.click();
        return true;
      })()`);
      await sleep(500);
    }
    tabTest.final = await tabState();
    tabTest.cleanupOk = tabTest.final.count === 1;
    tabTest.ok = Boolean(tabTest.newOk && tabTest.switchOk && tabTest.closeOk
      && tabTest.guestOk && tabTest.cleanupOk);
  } catch (e) {
    tabTest.ok = false;
    tabTest.error = String((e && e.message) || e).slice(0, 200);
  }

  console.log('UI_RESULT:' + JSON.stringify({
    ok: mid === !before && after === before && watchOk === true && cacheOk === true && sidebarOk === true && splitOk === true && formatOk === true && settingsOk === true && tabTest.ok === true,
    before, mid, after, watchOk, cacheOk, sidebarOk, splitOk, formatOk, formatBefore, formatSaved, formatBack, splitBefore, splitMid, splitAfter, splitMidSaved, splitAfterSaved,
    settingsOk, recOk, retentionOk, hardwareOk, settingsUi, recAfter, recBack, daysAfter, daysBack, hwAfter, hwBack,
    tabTest,
  }));
  app.exit(0);
}

async function runProxyDebug() {
  attachSniffer();
  createWindow();
  await sleep(1500);
  const ses = session.fromPartition(PARTITION);
  const targets = [
    'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
    'https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/720/Big_Buck_Bunny_720_10s_1MB.mp4',
    'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js',
    'https://serv-stream-cdn25.cdn-video.xyz/hls2/01/00083/zukeudoxva78_n/index-v1-a1.m3u8?t=rF5XTMXefPl8cNTD2PDENsSjrz6m0iHht',
    'https://serv-stream-cdn25.cdn-video.xyz/hls2/01/00083/zukeudoxva78_n/seg-1-v1-a1.ts?t=rF5XTMXefPl8cNTD2PDENsSjrz6m0iHht',
    'https://serv-stream-cdn25.cdn-video.xyz/hls2/01/00083/zukeudoxva78_n/seg-1-v1-a1.ts',
    // Redirect to an ad domain (to see whether blocking works after a redirect)
    'https://httpbin.org/redirect-to?url=https%3A%2F%2Fpagead2.googlesyndication.com%2Fpagead%2Fjs%2Fadsbygoogle.js',
  ];
  const out = { enabledAtStart: adblockState.enabled, engine: Boolean(adblockState.engine) };
  for (const on of [true, false]) {
    adblockState.enabled = on;
    await sleep(300);
    for (const t of targets) {
      const key = `${on ? 'adON' : 'adOFF'} ${new URL(t).host}`;
      try {
        const r = await ses.fetch(t, { headers: { 'user-agent': CHROME_UA } });
        out[key] = `status ${r.status}`;
      } catch (e) {
        out[key] = String((e && e.message) || e);
      }
    }
  }
  console.log('PROXY_DEBUG:' + JSON.stringify(out));
  app.exit(0);
}

async function runAudit() {
  const results = [];
  const add = (name, ok, detail = {}) => results.push({ name, ok: Boolean(ok), ...detail });

  const AUDIT_HLS = 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8';
  const AUDIT_SUB_HLS = 'https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_ts/master.m3u8';
  const auditStamp = Date.now();
  const auditPlayerKey = `audit-player-${auditStamp}`;
  const auditFileKey = `audit-file-${auditStamp}`;
  const auditSubKey = `audit-subs-${auditStamp}`;
  const auditDir = path.join(app.getPath('temp'), `bv-audit-${Date.now()}`);
  fs.mkdirSync(auditDir, { recursive: true });
  const originalOut = settings.outputDir;
  settings.outputDir = auditDir;
  const savedBrowseHistory = readBrowseHistory().map((entry) => ({ ...entry }));
  const savedSessionTabs = readSessionTabs();

  attachSniffer();
  createWindow();
  await sleep(2200);

  const ui = (code) => mainWindow.webContents.executeJavaScript(code, true);
  const view = (url) => ui(`document.getElementById('view').loadURL(${JSON.stringify(url)}).then(() => true)`);
  const guestWc = () => webContents.getAllWebContents().find((w) => w.getType() === 'webview');

  const waitDownload = async (opts, timeout = 120000) => {
    const { id } = await startDownload(opts);
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      await sleep(250);
      const ev = dlEvents.get(id);
      if (ev && ['done', 'error', 'cancelled'].includes(ev.status)) return ev;
    }
    return { status: 'timeout' };
  };

  try {
    /* ---------- 1) Package & tools ---------- */
    add('pkg.version', /^\d+\.\d+\.\d+$/.test(app.getVersion()), { version: app.getVersion() });
    add('pkg.ytdlp', fileExists(YTDLP), { path: YTDLP });
    add('pkg.ffmpeg', Boolean(FFMPEG_DIR));
    add('pkg.filters', fileExists(path.join(FILTERS_DIR, 'easylist.txt')));
    try { require('@ghostery/adblocker'); add('pkg.adblocker', true); } catch (e) { add('pkg.adblocker', false, { error: String(e.message) }); }
    let mediaReady = false;
    try { await fsp.access(path.join(BIN_DIR, 'yt-dlp'), fs.constants.X_OK); mediaReady = true; } catch { /* ignore */ }
    add('pkg.executable', mediaReady);

    /* ---------- 1a) Browser user agent ---------- */
    // Browsing must keep Electron's native UA: a rewritten Chrome UA makes
    // Cloudflare Turnstile loop between the page and its challenge frame.
    const browsingUa = session.fromPartition(PARTITION).getUserAgent();
    add('browser.native-ua', /Electron\//.test(browsingUa) && browsingUa === app.userAgentFallback, { ua: browsingUa });

    /* ---------- 1b) Start page ---------- */
    await view('file://' + path.join(UI_DIR, 'start.html'));
    await sleep(1200);
    let startProbe = {};
    try {
      startProbe = await guestWc().executeJavaScript(`(() => {
        const form = document.getElementById('search-form');
        const input = document.getElementById('q');
        const engines = document.querySelectorAll('.engine').length;
        return { form: Boolean(form), input: Boolean(input), engines, action: form ? form.getAttribute('action') : '' };
      })()`);
    } catch (e) { startProbe = { error: String(e) }; }
    add('ui.start-page', startProbe.form === true && startProbe.input === true && startProbe.engines >= 3, startProbe);

    /* ---------- 1c) Widevine ---------- */
    await view('file://' + path.join(UI_DIR, 'start.html'));
    await sleep(800);
    let wv = 'n/a';
    try {
      wv = await guestWc().executeJavaScript(`(async () => {
        const cfg = [{ initDataTypes: ['cenc'], videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }] }];
        try { await navigator.requestMediaKeySystemAccess('com.widevine.alpha', cfg); return 'supported'; }
        catch (e) { return 'unsupported: ' + e.name; }
      })()`);
    } catch (e) { wv = 'error: ' + String(e.message); }
    add('drm.widevine', String(wv) === 'supported', { result: wv });

    /* ---------- 2) UI ---------- */
    const domOk = await ui(`Boolean(document.querySelector('#view') && document.querySelector('#stream-list')
      && document.querySelector('#btn-adblock') && document.querySelector('#downloads') && document.querySelector('#sidebar'))`);
    add('ui.dom', domOk);

    const title = await ui('document.title');
    add('ui.title-version', String(title).includes(app.getVersion()), { title });

    const apiKeys = await ui('Object.keys(window.blobVideo || {})');
    const need = ['getStreams', 'getFormats', 'download', 'cancelDownload', 'pauseDownload', 'resumeDownload', 'activeDownloads', 'history', 'pageHistory', 'addPageHistory', 'removePageHistory', 'clearPageHistory', 'getSettings', 'playerToken', 'getUpdateState', 'checkForUpdates', 'downloadUpdate', 'onStreamFound', 'onDownloadEvent', 'onAdblockStats', 'allowNavigation', 'onProtectionBlocked', 'siteKey', 'onGuideToggle', 'onHistoryToggle', 'onUpdateState'];
    add('ui.preload-api', need.every((k) => apiKeys.includes(k)), { count: apiKeys.length });
    const cleanControls = await ui(`Boolean(document.querySelector('#auto-clean')
      && document.querySelector('#auto-clean-exceptions')
      && document.querySelector('#btn-exclude-site')
      && document.querySelector('#btn-clear-blocked')
      && document.querySelector('#blocked-hint'))`);
    add('ui.clean-controls', cleanControls);
    const siteKeyProbe = await ui("window.blobVideo.siteKey('https://www.news.foo.co.uk/a')");
    add('ui.site-key', siteKeyProbe === 'foo.co.uk', { siteKey: siteKeyProbe });
    const guideProbe = await ui(`(async () => {
      const btn = document.getElementById('btn-help');
      if (!btn) return { exists: false };
      const emptyBtn = Boolean(document.getElementById('empty-guide'));
      btn.click();
      await new Promise((r) => setTimeout(r, 300));
      const modal = document.getElementById('guide-modal');
      const open = Boolean(modal && !modal.classList.contains('hidden'));
      const heading = modal ? modal.querySelector('h2').textContent.trim() : '';
      const sections = modal ? modal.querySelectorAll('.guide-section').length : 0;
      const close = document.getElementById('guide-done');
      if (close) close.click();
      await new Promise((r) => setTimeout(r, 250));
      return { exists: true, emptyBtn, open, heading, sections, closed: Boolean(modal && modal.classList.contains('hidden')) };
    })()`);
    add('ui.guide', guideProbe.exists === true && guideProbe.emptyBtn === true && guideProbe.open === true
      && guideProbe.closed === true && guideProbe.sections >= 5 && guideProbe.heading.length > 0, guideProbe);

    /* ---------- 3) Sniffing ---------- */
    await view('file://' + path.join(APP_ROOT, 'test', 'selftest.html'));
    await sleep(11000);
    const hlsStreams = [...streams.values()].filter((s) => s.kind === 'hls');
    add('sniff.hls', hlsStreams.length >= 1, { count: hlsStreams.length });
    add('sniff.segments', stats.segments > 0, { segments: stats.segments });

    await view('file://' + path.join(APP_ROOT, 'test', 'file-test.html'));
    await sleep(5000);
    const fileStreams = [...streams.values()].filter((s) => s.kind === 'file');
    add('sniff.file', fileStreams.length >= 1, { count: fileStreams.length });
    add('sniff.persist', [...streams.values()].filter((s) => s.kind === 'hls').length >= 1, { total: streams.size });
    add('sniff.dedupe', new Set([...streams.values()].map((s) => s.url)).size === streams.size);

    /* ---------- 3b) Clear then refresh ---------- */
    await ui("document.getElementById('btn-clear').click()");
    await sleep(600);
    const afterClear = streams.size;
    await ui("document.getElementById('view').reload()");
    await sleep(9000);
    const afterReload = streams.size;
    add('sniff.restore-after-clear', afterClear === 0 && afterReload > 0, { afterClear, afterReload });
    let popupGuard = {};
    try {
      const before = popupsBlocked;
      await guestWc().executeJavaScript("window.open('http://127.0.0.1:9/audit-popup', '_blank')", true);
      await sleep(500);
      popupGuard = { before, after: popupsBlocked, counted: popupsBlocked === before + 1 };
    } catch (e) { popupGuard = { error: String(e && e.message) }; }
    add('protection.popup-block', popupGuard.counted === true, popupGuard);

    /* ---------- 4) Formats ---------- */
    let formatSummary = null;
    let formatError = '';
    for (let attempt = 0; attempt < 2 && !formatSummary; attempt += 1) {
      try {
        formatSummary = summarizeFormats(await runYtDlpJson(AUDIT_HLS, ''));
      } catch (e) {
        formatError = String(e.message);
        await sleep(1200);
      }
    }
    if (formatSummary) {
      add('formats.list', formatSummary.formats.length >= 3, { count: formatSummary.formats.length, top: formatSummary.formats[0] && formatSummary.formats[0].label });
      add('formats.urls', formatSummary.formats.some((f) => /^https?:/i.test(f.url || '')), {
        protocol: formatSummary.formats[0] && formatSummary.formats[0].protocol,
      });
      const keyA = hlsStreamKey('https://cdn.example.test/master.m3u8?t=one&e=100&id=7');
      const keyB = hlsStreamKey('https://cdn.example.test/master.m3u8?e=999&t=two&id=7');
      const keyC = hlsStreamKey('https://cdn.example.test/master.m3u8?t=one&e=100&id=8');
      add('hls.token-key', keyA === keyB && keyA !== keyC, { a: keyA, b: keyB, c: keyC });
      const frameA = requestFrameUrl({ frame: { url: 'https://embed.example.test/player.html' }, referrer: '' });
      const frameB = requestFrameUrl({ frame: null, referrer: 'https://fallback.example.test/watch' });
      const frameC = requestFrameUrl({ frame: { url: 'about:blank' }, referrer: '' });
      add('sniff.frame-url', frameA === 'https://embed.example.test/player.html'
        && frameB === 'https://fallback.example.test/watch' && frameC === '', { a: frameA, b: frameB, c: frameC });
    } else {
      add('formats.list', false, { error: formatError });
    }

    const subtitleSummary = summarizeSubtitles({
      subtitles: {
        ar: [
          { ext: 'json3', url: 'https://example.test/ar.json3', name: 'Arabic' },
          { ext: 'vtt', url: 'https://example.test/ar.vtt', name: 'Arabic' },
        ],
        en: [{ ext: 'srt', url: 'https://example.test/en.srt', name: 'English' }],
      },
      automatic_captions: {
        ar: [{ ext: 'vtt', url: 'https://example.test/ar-auto.vtt', name: 'Arabic auto' }],
        fr: [{ ext: 'vtt', url: 'https://example.test/fr-auto.vtt', name: 'French auto' }],
      },
    });
    add('subs.summary', subtitleSummary.length === 3
      && subtitleSummary[0].url === 'https://example.test/ar.vtt' && subtitleSummary[0].automatic === false
      && subtitleSummary[1].url === 'https://example.test/en.srt'
      && subtitleSummary[2].url === 'https://example.test/fr-auto.vtt' && subtitleSummary[2].automatic === true,
    { items: subtitleSummary.map((s) => ({ lang: s.lang, ext: s.url.split('.').pop(), auto: s.automatic })) });

    /* ---------- 5) Download ---------- */
    const d1 = await waitDownload({ url: AUDIT_HLS, formatId: 'worst', title: 'test 1' });
    add('download.first', d1.status === 'done' && /^video\d{2,}\.mp4$/.test(d1.filename || ''), { file: d1.filename });
    if (d1.path) add('download.file-exists', fs.existsSync(d1.path), { size: fs.existsSync(d1.path) ? fs.statSync(d1.path).size : 0 });

    const d2 = await waitDownload({ url: AUDIT_HLS, formatId: 'worst', title: 'test 2' });
    add('download.second', d2.status === 'done' && d2.filename !== d1.filename, { file: d2.filename });

    let c1 = { status: 'idle' };
    let c2 = { status: 'idle' };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const pair = await Promise.all([
        waitDownload({ url: AUDIT_HLS, formatId: 'worst' }),
        waitDownload({ url: AUDIT_HLS, formatId: 'worst' }),
      ]);
      [c1, c2] = pair;
      if (c1.status === 'done' && c2.status === 'done' && c1.filename !== c2.filename) break;
      await sleep(1500); // may fail due to network only
    }
    add('download.concurrent', c1.status === 'done' && c2.status === 'done' && c1.filename !== c2.filename, { a: c1.filename, b: c2.filename, s1: c1.status, s2: c2.status });

    const cancelJob = await startDownload({ url: AUDIT_HLS, formatId: 'best' });
    await sleep(1800);
    const runningJob = downloads.get(cancelJob.id);
    let cancelEv = { status: 'missing' };
    if (runningJob) {
      runningJob.cancelled = true;
      try { runningJob.proc.kill('SIGINT'); } catch { /* ignore */ }
      const t0 = Date.now();
      while (Date.now() - t0 < 30000) {
        await sleep(250);
        const ev = dlEvents.get(cancelJob.id);
        if (ev && ['done', 'error', 'cancelled'].includes(ev.status)) { cancelEv = ev; break; }
      }
    }
    add('download.cancel', cancelEv.status === 'cancelled', { status: cancelEv.status });

    const de = await waitDownload({ url: 'https://example.com/definitely-not-a-video.m3u8', formatId: 'worst' }, 45000);
    add('download.error', de.status === 'error', { message: String(de.message || '').slice(0, 70) });

    const retryPolicy = isRetryableDownloadError('HTTP Error 404') === false
      && isRetryableDownloadError('Unsupported URL') === false
      && isRetryableDownloadError('Connection reset by peer') === true;
    add('download.retry-policy', retryPolicy);

    /* ---------- 5b) Download: pause, resume, persistence and auto-retry ---------- */
    let dlTestServer = null;
    let dlSample = '';
    try {
      const http = require('node:http');
      dlSample = path.join(app.getPath('temp'), `bv-audit-dl-${Date.now()}.mp4`);
      const generated = FFMPEG_DIR ? await runFfmpeg(path.join(FFMPEG_DIR, 'ffmpeg'), [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'color=c=0x223355:s=320x180:d=8',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '32k', '-shortest', dlSample,
      ]) : false;
      if (!generated || !fs.existsSync(dlSample)) throw new Error('Could not create the local download test video');
      const data = fs.readFileSync(dlSample);
      let retryFailures = 0;
      dlTestServer = http.createServer((req, res) => {
        const reqUrl = new URL(req.url, 'http://127.0.0.1');
        if (reqUrl.pathname === '/retry.mp4' && retryFailures < 2) {
          retryFailures += 1;
          req.socket.destroy();
          return;
        }
        if (!['/pause.mp4', '/retry.mp4'].includes(reqUrl.pathname)) {
          res.writeHead(404);
          res.end();
          return;
        }
        const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
        let start = m ? Number(m[1]) : 0;
        let end = m && m[2] ? Math.min(Number(m[2]), data.length - 1) : data.length - 1;
        if (!Number.isFinite(start) || start < 0 || start > end) {
          res.writeHead(416);
          res.end();
          return;
        }
        const partial = Boolean(m);
        res.writeHead(partial ? 206 : 200, {
          'content-type': 'video/mp4',
          'accept-ranges': 'bytes',
          'content-length': end - start + 1,
          ...(partial ? { 'content-range': `bytes ${start}-${end}/${data.length}` } : {}),
        });
        if (req.method === 'HEAD') { res.end(); return; }
        let pos = start;
        const pump = () => {
          if (pos > end) { res.end(); return; }
          const chunk = data.subarray(pos, Math.min(pos + 4096, end + 1));
          pos += chunk.length;
          if (!res.write(chunk)) res.once('drain', () => setTimeout(pump, 250));
          else setTimeout(pump, 250);
        };
        pump();
      });
      const port = await new Promise((resolve) => {
        dlTestServer.listen(0, '127.0.0.1', () => resolve(dlTestServer.address().port));
      });

      const pauseStarted = await startDownload({ url: `http://127.0.0.1:${port}/pause.mp4`, title: 'Pause test', kind: 'file' });
      let beforePause = null;
      for (let i = 0; i < 100; i += 1) {
        await sleep(200);
        const ev = dlEvents.get(pauseStarted.id);
        if (ev && ev.status === 'downloading') { beforePause = ev; break; }
      }
      const pauseResult = pauseDownload(pauseStarted.id);
      let pausedEv = null;
      for (let i = 0; i < 100; i += 1) {
        await sleep(200);
        const ev = dlEvents.get(pauseStarted.id);
        if (ev && ev.status === 'paused') { pausedEv = ev; break; }
      }
      await sleep(250);
      const pausedJob = downloads.get(pauseStarted.id);
      let jobRecord = null;
      try {
        jobRecord = JSON.parse(fs.readFileSync(downloadJobsFile(), 'utf8')).find((j) => j.id === pauseStarted.id) || null;
      } catch { /* ignore */ }
      let partExists = false;
      if (pausedJob) {
        try {
          const dir = jobDirFor(pausedJob);
          partExists = fs.readdirSync(dir).some((name) => {
            const full = path.join(dir, name);
            return fs.statSync(full).isFile() && fs.statSync(full).size > 0;
          });
        } catch { /* ignore */ }
      }
      add('download.pause', Boolean(beforePause && pauseResult && pausedEv), {
        before: beforePause && beforePause.status,
        paused: pausedEv && pausedEv.status,
        percent: pausedEv && pausedEv.percent,
      });
      add('download.paused-data', Boolean(partExists && pausedJob && pausedJob.status === 'paused'), { part: partExists });
      add('download.persisted', Boolean(jobRecord && jobRecord.status === 'paused'), {
        saved: Boolean(jobRecord),
        status: jobRecord && jobRecord.status,
      });

      const resumeResult = await resumeDownload(pauseStarted.id);
      let resumeEv = null;
      for (let i = 0; i < 240; i += 1) {
        await sleep(200);
        const ev = dlEvents.get(pauseStarted.id);
        if (ev && ['done', 'error', 'cancelled'].includes(ev.status)) { resumeEv = ev; break; }
      }
      let sameFile = false;
      try {
        if (resumeEv && resumeEv.path) {
          sameFile = crypto.createHash('sha256').update(fs.readFileSync(resumeEv.path)).digest('hex')
            === crypto.createHash('sha256').update(data).digest('hex');
        }
      } catch { /* ignore */ }
      add('download.resume', Boolean(resumeResult && resumeResult.ok && resumeEv && resumeEv.status === 'done'), {
        status: resumeEv && resumeEv.status,
        file: resumeEv && resumeEv.filename,
      });
      add('download.resume-integrity', Boolean(sameFile), { same: sameFile });

      const retryJob = await startDownload({ url: `http://127.0.0.1:${port}/retry.mp4`, title: 'Retry test', kind: 'file' });
      const retries = [];
      let retryFinal = null;
      for (let i = 0; i < 300; i += 1) {
        await sleep(200);
        const ev = dlEvents.get(retryJob.id);
        if (!ev) continue;
        if (ev.status === 'retrying' && retries[retries.length - 1] !== ev.attempt) retries.push(ev.attempt);
        if (['done', 'error', 'cancelled'].includes(ev.status)) { retryFinal = ev; break; }
      }
      add('download.auto-retry', retries.length >= 1 && Boolean(retryFinal && retryFinal.status === 'done'), {
        retries,
        status: retryFinal && retryFinal.status,
      });
    } catch (e) {
      const detail = { error: String((e && e.message) || e).slice(0, 180) };
      add('download.pause', false, detail);
      add('download.paused-data', false, detail);
      add('download.persisted', false, detail);
      add('download.resume', false, detail);
      add('download.resume-integrity', false, detail);
      add('download.auto-retry', false, detail);
    } finally {
      try { if (dlTestServer && dlTestServer.closeAllConnections) dlTestServer.closeAllConnections(); } catch { /* ignore */ }
      try { if (dlTestServer) dlTestServer.close(); } catch { /* ignore */ }
      try { if (dlSample) await fsp.unlink(dlSample); } catch { /* ignore */ }
    }

    await sleep(800);
    const entries = fs.readdirSync(auditDir);
    const videos = entries.filter((f) => /^video\d+\.mp4$/i.test(f)).sort();
    const leftovers = entries.filter((f) => f.startsWith('.bvtmp-') || f.endsWith('.part'));
    add('fs.naming', videos.length >= 4, { videos: videos.join(', ') });
    add('fs.unique', new Set(videos).size === videos.length);
    add('fs.cleanup', leftovers.length === 0, { leftovers: leftovers.join(', ') });

    /* ---------- 6) Ads ---------- */
    // Wait for the ad-block engine (loads 250ms after start) for a deterministic result
    for (let i = 0; i < 20 && !adblockState.engine; i += 1) await sleep(250);
    adblockState.enabled = true;

    await view('file://' + path.join(APP_ROOT, 'test', 'ads.html'));
    await sleep(6000);
    add('adblock.blocked', adblockState.blocked >= 3, { blocked: adblockState.blocked });
    let mediaStatus = null;
    try { mediaStatus = await guestWc().executeJavaScript('window.__media || null'); } catch { /* ignore */ }
    add('adblock.media-pass', String(mediaStatus).startsWith('ok'), { media: mediaStatus });

    await ui("document.getElementById('btn-adblock').click()");
    await sleep(500);
    const off = adblockState.enabled === false;
    await ui("document.getElementById('btn-adblock').click()");
    await sleep(400);
    add('adblock.toggle', off && adblockState.enabled === true);
    const reasonOff = navigationBlockReason('https://ads.other.test/x', 'https://news.example.com/a', {
      bypass: false, learnedHosts: [], guardActive: false,
    });
    const reasonOn = navigationBlockReason('https://ads.other.test/x', 'https://news.example.com/a', {
      bypass: false, learnedHosts: [], guardActive: true,
    });
    const reasonSame = navigationBlockReason('https://www.news.example.com/b', 'https://news.example.com/a', {
      bypass: false, learnedHosts: [], guardActive: true,
    });
    const reasonLearned = navigationBlockReason('https://ads.other.test/x', 'https://news.example.com/a', {
      bypass: false, learnedHosts: ['ads.other.test'], guardActive: false,
    });
    const reasonBypass = navigationBlockReason('https://ads.other.test/x', 'https://news.example.com/a', {
      bypass: true, learnedHosts: [], guardActive: true,
    });
    const reasonChallenge = navigationBlockReason('https://challenges.cloudflare.com/turnstile', 'https://news.example.com/a', {
      bypass: false, learnedHosts: [], guardActive: true,
    });
    const reasonSpoof = navigationBlockReason('https://ads.other.test/?next=turnstile', 'https://news.example.com/a', {
      bypass: false, learnedHosts: [], guardActive: true,
    });
    const reasonPsl = navigationBlockReason('https://ads.bar.co.uk/x', 'https://news.foo.co.uk/', {
      bypass: false, learnedHosts: [], guardActive: true,
    });
    const reasonSameLearned = navigationBlockReason('https://ads.other.test/next', 'https://ads.other.test/current', {
      bypass: false, learnedHosts: ['ads.other.test'], guardActive: false,
    });
    add('protection.nav-rules', reasonOff === '' && reasonOn === 'guard' && reasonSame === ''
      && reasonLearned === 'learned' && reasonBypass === '' && reasonChallenge === '' && reasonSpoof === 'guard'
      && reasonPsl === 'guard' && reasonSameLearned === '',
    { reasonOff, reasonOn, reasonSame, reasonLearned, reasonBypass, reasonChallenge, reasonSpoof, reasonPsl, reasonSameLearned });

    /* ---------- 7) Player ---------- */
    const playerUrl = 'file://' + path.join(UI_DIR, 'player.html')
      + `?src=${encodeURIComponent(AUDIT_HLS)}&type=hls&ref=${encodeURIComponent('https://example.com/')}`
      + `&title=${encodeURIComponent('test')}&key=${encodeURIComponent(auditPlayerKey)}&t=${MEDIA_TOKEN}`;
    await view(playerUrl);
    await sleep(11000);
    let probe = {};
    try {
      probe = await guestWc().executeJavaScript(`(async () => {
        const v = document.querySelector('video');
        if (!v) return { playing: false, width: 0 };
        const started = !v.paused && v.currentTime > 0;
        const width = v.videoWidth;
        v.currentTime = 300;
        await new Promise((r) => setTimeout(r, 3500));
        return {
          playing: started,
          width,
          seekedTo: Math.round(v.currentTime),
          duration: Math.round(v.duration),
          engine: Boolean(window.shaka && window.shaka.Player),
          hlsJs: Boolean(window.Hls),
        };
      })()`);
    } catch (e) { probe = { error: String(e) }; }
    add('player.hls', probe.playing === true && probe.width > 0, probe);
    add('player.hls-seek', Number(probe.seekedTo) >= 290, { seekedTo: probe.seekedTo, duration: probe.duration });
    add('player.engine', probe.engine === true && probe.hlsJs === false, {
      engine: probe.engine, hlsJs: probe.hlsJs,
    });

    /* ---------- 7a-1b) Player: subtitles - local file and menu ---------- */
    let localSubs = {};
    let localMenu = {};
    try {
      await guestWc().executeJavaScript(`(() => {
        const dt = new DataTransfer();
        dt.items.add(new File(['1\\n00:00:01,000 --> 00:00:04,000\\nمرحباً بالعالم\\n\\n2\\n00:00:05,000 --> 00:00:08,000\\nSecond cue\\n'], 'arabic-test.srt', { type: 'application/x-subrip' }));
        const input = document.getElementById('subs-file');
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`, true);
      for (let i = 0; i < 20; i += 1) {
        await sleep(200);
        localSubs = await guestWc().executeJavaScript(`(() => {
          const v = document.querySelector('video');
          const track = v ? [...v.textTracks].find((t) => t.label === 'arabic test') : null;
          return { found: Boolean(track), cues: track && track.cues ? track.cues.length : 0, mode: track && track.mode };
        })()`);
        if (localSubs.found && localSubs.cues >= 2) break;
      }
      await guestWc().executeJavaScript("document.getElementById('subs-btn').click(); true", true);
      await sleep(350);
      localMenu = await guestWc().executeJavaScript(`(() => ({
        items: [...document.querySelectorAll('#subs-list .subs-item')].map((b) => b.textContent.trim()),
        titles: [...document.querySelectorAll('#subs-list .subs-title')].map((e) => e.textContent),
        open: !document.getElementById('subs-menu').classList.contains('hidden'),
      }))()`);
      await guestWc().executeJavaScript("document.getElementById('subs-btn').click(); true", true);
    } catch (e) { localSubs = { error: String((e && e.message) || e) }; }
    add('player.subtitle-local', Boolean(localSubs.found && localSubs.cues >= 2 && localSubs.mode === 'showing'), localSubs);
    add('player.subtitle-menu', Boolean(localMenu.open && localMenu.items.length >= 2
      && localMenu.titles.length >= 1
      && localMenu.items.some((text) => /arabic test/i.test(text))), localMenu);

    /* ---------- 7a-2) Player: fullscreen ---------- */
    let fullscreenProbe = {};
    try {
      // Like the native video button: request without awaiting the promise so a
      // denied permission cannot stall the audit.
      await guestWc().executeJavaScript('void document.getElementById("video").requestFullscreen(); true', true);
      let opened = null;
      for (let i = 0; i < 24; i += 1) {
        await sleep(250);
        const frame = await ui(`(() => {
          const r = document.getElementById('view').getBoundingClientRect();
          return {
            cls: document.documentElement.classList.contains('video-fullscreen'),
            topbar: getComputedStyle(document.getElementById('topbar')).display,
            sidebar: getComputedStyle(document.getElementById('sidebar')).display,
            view: [Math.round(r.width), Math.round(r.height)],
            win: [innerWidth, innerHeight]
          };
        })()`);
        let guestFull = false;
        try { guestFull = await guestWc().executeJavaScript('Boolean(document.fullscreenElement)'); } catch { /* ignore */ }
        opened = { ...frame, guestFull, windowFull: mainWindow.isFullScreen() };
        if (guestFull && opened.windowFull && opened.cls && opened.topbar === 'none'
          && opened.sidebar === 'none'
          && Math.abs(opened.view[0] - opened.win[0]) <= 2
          && Math.abs(opened.view[1] - opened.win[1]) <= 2) break;
      }
      await guestWc().executeJavaScript('if (document.fullscreenElement) document.exitFullscreen(); true', true).catch(() => {});
      let closed = false;
      for (let i = 0; i < 24; i += 1) {
        await sleep(250);
        let guestFull = true;
        try { guestFull = await guestWc().executeJavaScript('Boolean(document.fullscreenElement)'); } catch { /* ignore */ }
        const cls = await ui("document.documentElement.classList.contains('video-fullscreen')");
        if (!mainWindow.isFullScreen() && cls === false && guestFull === false) { closed = true; break; }
      }
      fullscreenProbe = { ...(opened || {}), closed };
      add('player.fullscreen', Boolean(opened && opened.windowFull && opened.guestFull && opened.cls
        && opened.topbar === 'none' && opened.sidebar === 'none'
        && Math.abs(opened.view[0] - opened.win[0]) <= 2
        && Math.abs(opened.view[1] - opened.win[1]) <= 2 && closed), fullscreenProbe);
    } catch (e) {
      fullscreenProbe = { error: String((e && e.message) || e) };
      add('player.fullscreen', false, fullscreenProbe);
    } finally {
      try { if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false); } catch { /* ignore */ }
      try {
        await guestWc().executeJavaScript('if (document.fullscreenElement) document.exitFullscreen(); true', true);
      } catch { /* ignore */ }
    }

    /* ---------- 7a-3) Player: resume playback position ---------- */
    let beforeReloadTime = 0;
    let positionResume = null;
    try {
      beforeReloadTime = Number(await guestWc().executeJavaScript(`(async () => {
        const v = document.querySelector('video');
        v.pause();
        await new Promise((r) => setTimeout(r, 900));
        return Math.round(v.currentTime);
      })()`)) || 0;
      await view(playerUrl);
      let promptVisible = false;
      for (let i = 0; i < 100; i += 1) {
        await sleep(250);
        try {
          promptVisible = await guestWc().executeJavaScript("Boolean(document.getElementById('resume') && !document.getElementById('resume').classList.contains('hidden'))");
        } catch { promptVisible = false; }
        if (promptVisible) break;
      }
      let note = '';
      if (promptVisible) note = await guestWc().executeJavaScript("document.getElementById('resume-note').textContent");
      add('player.position-prompt', promptVisible === true && beforeReloadTime > 10, {
        before: beforeReloadTime,
        visible: promptVisible,
        note,
      });
      if (promptVisible) {
        await guestWc().executeJavaScript("document.getElementById('resume-go').click(); true", true);
        await sleep(4000);
        positionResume = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify((() => {
          const v = document.querySelector('video');
          return { paused: v.paused, time: Math.round(v.currentTime), promptHidden: document.getElementById('resume').classList.contains('hidden') };
        })())`));
      }
      add('player.position-resume', Boolean(positionResume && positionResume.paused === false
        && positionResume.time >= beforeReloadTime - 5 && positionResume.promptHidden), positionResume || {});
      await guestWc().executeJavaScript(`(() => { const v = document.querySelector('video'); if (v) v.pause(); return true; })()`).catch(() => {});
      await sleep(700);
      clearWatchPosition(auditPlayerKey);
    } catch (e) {
      const detail = { error: String((e && e.message) || e).slice(0, 160) };
      add('player.position-prompt', false, detail);
      add('player.position-resume', false, detail);
    }

    /* ---------- 7a-3b) Player: quality selection ---------- */
    let qualityState = {};
    try {
      await guestWc().executeJavaScript(`(() => {
        const v = document.querySelector('video');
        if (v) v.play().catch(() => {});
        document.getElementById('playback-btn').click();
        return true;
      })()`, true);
      await sleep(400);
      const qualityMenu = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify((() => {
        const items = [...document.querySelectorAll('#playback-list [data-height]')];
        return {
          open: !document.getElementById('playback-menu').classList.contains('hidden'),
          items: items.map((item) => ({
            height: Number(item.dataset.height),
            checked: item.getAttribute('aria-checked') === 'true',
          })),
        };
      })())`));
      const heights = qualityMenu.items.map((item) => item.height).filter(Boolean).sort((a, b) => a - b);
      const low = heights[0];
      if (!low) {
        add('player.quality', false, { menu: qualityMenu });
      } else {
        await guestWc().executeJavaScript(`(() => {
          const items = [...document.querySelectorAll('#playback-list [data-height]')];
          const item = items.find((el) => Number(el.dataset.height) === ${low});
          if (item) item.click();
          return true;
        })()`, true);
        let selected = {};
        for (let i = 0; i < 48; i += 1) {
          await sleep(250);
          selected = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify((() => {
            const v = document.querySelector('video');
            const checked = Boolean(document.querySelector('#playback-list [data-height="${low}"][aria-checked="true"]'));
            try {
              const player = shakaPlayer;
              const active = (player.getVideoTracks() || []).find((track) => track.active) || null;
              const height = active
                ? Math.max(Number(active.height) || 0, Math.round((Number(active.width) || 0) * 9 / 16))
                : 0;
              return {
                height,
                checked,
                abr: player.getConfiguration().abr.enabled !== false,
                width: v ? v.videoWidth : 0,
              };
            } catch (e) {
              return { checked, width: v ? v.videoWidth : 0, error: String((e && e.message) || e) };
            }
          })())`));
          if (selected.abr === false && Number(selected.height) === low) break;
        }
        await guestWc().executeJavaScript(`(() => {
          const item = document.querySelector('#playback-list [data-quality="auto"]');
          if (item) item.click();
          return true;
        })()`, true);
        await sleep(500);
        const auto = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify((() => {
          try {
            return {
              abr: shakaPlayer.getConfiguration().abr.enabled !== false,
              checked: Boolean(document.querySelector('#playback-list [data-quality="auto"][aria-checked="true"]')),
              open: !document.getElementById('playback-menu').classList.contains('hidden'),
            };
          } catch (e) {
            return { error: String((e && e.message) || e) };
          }
        })())`));
        qualityState = { menu: qualityMenu, low, selected, auto };
        add('player.quality', qualityMenu.open === true && heights.length >= 2
          && selected.abr === false && Number(selected.height) === low
          && auto.abr === true && auto.checked === true, qualityState);
      }
      await guestWc().executeJavaScript(`(() => {
        if (!document.getElementById('playback-menu').classList.contains('hidden')) {
          document.getElementById('playback-btn').click();
        }
        const v = document.querySelector('video');
        if (v) v.pause();
        return true;
      })()`).catch(() => {});
      await sleep(500);
      clearWatchPosition(auditPlayerKey);
    } catch (e) {
      add('player.quality', false, { error: String((e && e.message) || e).slice(0, 160) });
    }

    /* ---------- 7a-4) Player: subtitles from an HLS manifest ---------- */
    let hlsSubtitles = {};
    try {
      const subtitlePlayer = 'file://' + path.join(UI_DIR, 'player.html')
        + `?src=${encodeURIComponent(AUDIT_SUB_HLS)}&type=hls&ref=${encodeURIComponent('https://example.com/')}`
        + `&title=${encodeURIComponent('Subtitle audit')}&key=${encodeURIComponent(auditSubKey)}&t=${MEDIA_TOKEN}`;
      await view(subtitlePlayer);
      let tracks = [];
      for (let i = 0; i < 140; i += 1) {
        await sleep(250);
        try {
          tracks = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify((() => {
            const v = document.querySelector('video');
            if (!v) return [];
            return [...v.textTracks]
              .filter((t) => t.kind === 'subtitles' || t.kind === 'captions')
              .map((t) => ({ kind: t.kind, label: t.label, mode: t.mode, cues: t.cues ? t.cues.length : 0 }));
          })())`));
        } catch { tracks = []; }
        if (tracks.some((t) => t.cues > 0)) break;
      }
      hlsSubtitles = { tracks };
      add('player.hls-subtitles', tracks.length > 0 && tracks.some((t) => t.cues > 0), { tracks });
      try {
        await guestWc().executeJavaScript(
          "(() => { const b = document.getElementById('subs-btn'); if (b) b.click(); return true; })()", true
        );
        await sleep(400);
        await guestWc().executeJavaScript(
          "(() => { const item = document.querySelector('#subs-list .subs-item'); if (item) item.click(); return true; })()", true
        );
        let storedSubtitlePref = null;
        for (let i = 0; i < 30; i += 1) {
          await sleep(150);
          storedSubtitlePref = getPlayerPrefs(auditSubKey);
          if (storedSubtitlePref && storedSubtitlePref.subtitle
            && storedSubtitlePref.subtitle.mode === 'off') break;
        }
        await view(subtitlePlayer);
        let offTracks = [];
        for (let i = 0; i < 140; i += 1) {
          await sleep(250);
          try {
            offTracks = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify((() => {
              const v = document.querySelector('video');
              if (!v) return [];
              return [...v.textTracks]
                .filter((track) => track.kind === 'subtitles' || track.kind === 'captions')
                .map((track) => ({
                  label: track.label,
                  mode: track.mode,
                  cues: track.cues ? track.cues.length : 0,
                }));
            })())`));
          } catch { offTracks = []; }
          if (Array.isArray(offTracks) && offTracks.some((track) => track.cues > 0)) break;
        }
        await sleep(1500);
        if (Array.isArray(offTracks) && offTracks.length) {
          try {
            offTracks = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify((() => {
              const v = document.querySelector('video');
              if (!v) return [];
              return [...v.textTracks]
                .filter((track) => track.kind === 'subtitles' || track.kind === 'captions')
                .map((track) => ({
                  label: track.label,
                  mode: track.mode,
                  cues: track.cues ? track.cues.length : 0,
                }));
            })())`));
          } catch { /* keep previous probe */ }
        }
        add('player.subtitle-pref', Boolean(storedSubtitlePref && storedSubtitlePref.subtitle
          && storedSubtitlePref.subtitle.mode === 'off')
          && Array.isArray(offTracks) && offTracks.length > 0
          && offTracks.every((track) => track.mode !== 'showing'),
        { stored: storedSubtitlePref, tracks: offTracks });
      } catch (e) {
        add('player.subtitle-pref', false, { error: String((e && e.message) || e).slice(0, 160) });
      } finally {
        try { setPlayerPrefs(auditSubKey, { subtitle: null }); } catch { /* ignore */ }
      }
      await guestWc().executeJavaScript(`(() => { const v = document.querySelector('video'); if (v) v.pause(); return true; })()`).catch(() => {});
      await sleep(500);
      clearWatchPosition(auditSubKey);
    } catch (e) {
      add('player.hls-subtitles', false, { error: String((e && e.message) || e).slice(0, 160) });
    }

    /* ---------- 7a-5) Subtitles: collected from page requests ---------- */
    let subPageServer = null;
    try {
      const http = require('node:http');
      let subPagePort = 0;
      subPageServer = http.createServer((req, res) => {
        const reqUrl = new URL(req.url, 'http://127.0.0.1');
        if (reqUrl.pathname === '/page.html') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><title>Subtitle audit page</title><script>'
            + "fetch('/subs/ar.vtt').catch(() => {});fetch('/subs/en.srt').catch(() => {});"
            + '</script>');
          return;
        }
        if (reqUrl.pathname === '/subs/ar.vtt') {
          res.writeHead(200, { 'content-type': 'text/vtt; charset=utf-8' });
          res.end('WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nمرحباً');
          return;
        }
        if (reqUrl.pathname === '/subs/en.srt') {
          res.writeHead(200, { 'content-type': 'application/x-subrip; charset=utf-8' });
          res.end('1\n00:00:00,000 --> 00:00:02,000\nHello\n');
          return;
        }
        res.writeHead(404);
        res.end();
      });
      subPagePort = await new Promise((resolve) => {
        subPageServer.listen(0, '127.0.0.1', () => resolve(subPageServer.address().port));
      });
      const page = `http://127.0.0.1:${subPagePort}/page.html`;
      await view(page);
      await sleep(1800);
      const found = subtitlesForPage(page);
      add('subs.page', found.length >= 2
        && found.some((sub) => sub.lang === 'ar') && found.some((sub) => sub.lang === 'en'),
      { count: found.length, langs: found.map((sub) => sub.lang), labels: found.map((sub) => sub.label) });
    } catch (e) {
      add('subs.page', false, { error: String((e && e.message) || e).slice(0, 160) });
    } finally {
      try { if (subPageServer && subPageServer.closeAllConnections) subPageServer.closeAllConnections(); } catch { /* ignore */ }
      try { if (subPageServer) subPageServer.close(); } catch { /* ignore */ }
    }

    /* ---------- 7b) Player: direct file ---------- */
    const playerFile = 'file://' + path.join(UI_DIR, 'player.html')
      + '?src=' + encodeURIComponent('https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/720/Big_Buck_Bunny_720_10s_1MB.mp4')
      + '&type=file&ref=' + encodeURIComponent('https://test-videos.co.uk/')
      + '&title=' + encodeURIComponent('Direct file')
      + '&key=' + encodeURIComponent(auditFileKey) + '&t=' + MEDIA_TOKEN;
    mainWindow.focus();
    mainWindow.webContents.focus();
    await view(playerFile);
    await sleep(7000);
    let fileProbe = {};
    try {
      fileProbe = await guestWc().executeJavaScript(`(async () => {
        const v = document.querySelector('video');
        if (!v) return { ready: -1, width: 0 };
        v.currentTime = 6;
        await new Promise((r) => setTimeout(r, 1200));
        return { ready: v.readyState, width: v.videoWidth, seekedTo: Math.round(v.currentTime * 10) / 10 };
      })()`);
    } catch (e) { fileProbe = { error: String(e) }; }
    add('player.file', fileProbe.ready >= 1 && fileProbe.width > 0 && fileProbe.seekedTo >= 5.5, fileProbe);
    let titleProbe = {};
    try {
      titleProbe = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify({
        title: document.getElementById('title').textContent,
        documentTitle: document.title,
        localized: document.getElementById('title').hasAttribute('data-i18n'),
        hint: document.getElementById('hint').textContent,
      })`));
    } catch (e) { titleProbe = { error: String((e && e.message) || e) }; }
    add('player.title', titleProbe.title === 'Direct file'
      && String(titleProbe.documentTitle).includes('Direct file')
      && titleProbe.localized === false
      && String(titleProbe.hint).includes('J/L'), titleProbe);
    let keyboardProbe = {};
    try {
      keyboardProbe = await guestWc().executeJavaScript(`(async () => {
        const v = document.querySelector('video');
        if (!v) return { error: 'no video' };
        v.pause();
        v.currentTime = 1;
        await new Promise((r) => setTimeout(r, 350));
        return { focused: document.hasFocus(), before: Math.round(v.currentTime * 10) / 10 };
      })()`);
      const guest = guestWc();
      if (keyboardProbe.focused) {
        guest.sendInputEvent({ type: 'keyDown', keyCode: 'Right' });
        guest.sendInputEvent({ type: 'keyUp', keyCode: 'Right' });
        await sleep(400);
        keyboardProbe.afterRight = await guest.executeJavaScript(
          'Math.round(document.querySelector("video").currentTime * 10) / 10'
        );
        guest.sendInputEvent({ type: 'keyDown', keyCode: 'Left' });
        guest.sendInputEvent({ type: 'keyUp', keyCode: 'Left' });
        await sleep(400);
        keyboardProbe.afterLeft = await guest.executeJavaScript(
          'Math.round(document.querySelector("video").currentTime * 10) / 10'
        );
        guest.sendInputEvent({ type: 'keyDown', keyCode: 'J' });
        guest.sendInputEvent({ type: 'keyUp', keyCode: 'J' });
        await sleep(400);
        keyboardProbe.afterJ = await guest.executeJavaScript(
          'Math.round(document.querySelector("video").currentTime * 10) / 10'
        );
        guest.sendInputEvent({ type: 'keyDown', keyCode: 'L' });
        guest.sendInputEvent({ type: 'keyUp', keyCode: 'L' });
        await sleep(400);
        keyboardProbe.afterL = await guest.executeJavaScript(
          'Math.round(document.querySelector("video").currentTime * 10) / 10'
        );
      }
    } catch (e) { keyboardProbe = { error: String(e && e.message || e) }; }
    add('player.keyboard', keyboardProbe.focused === true
      && keyboardProbe.afterRight >= keyboardProbe.before + 4
      && keyboardProbe.afterLeft <= keyboardProbe.afterRight - 4, keyboardProbe);
    add('player.keyboard-jl', keyboardProbe.focused === true
      && keyboardProbe.afterJ <= Math.max(0, keyboardProbe.afterLeft - 8)
      && keyboardProbe.afterL >= keyboardProbe.afterJ + 6, keyboardProbe);

    let focusButtonProbe = {};
    try {
      const guest = guestWc();
      guest.focus();
      await guest.executeJavaScript(`(() => {
        const v = document.querySelector('video');
        if (!v) return false;
        v.pause();
        v.currentTime = 2;
        v.volume = 0.5;
        window.__focusKeys = 0;
        window.addEventListener('keydown', () => { window.__focusKeys += 1; }, true);
        return true;
      })()`);
      const openMenus = JSON.parse(await guest.executeJavaScript(`JSON.stringify({
        playback: !document.getElementById('playback-menu').classList.contains('hidden'),
        subtitles: !document.getElementById('subs-menu').classList.contains('hidden'),
      })`));
      if (openMenus.playback || openMenus.subtitles) {
        guest.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        guest.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
        await sleep(250);
        if (openMenus.playback && openMenus.subtitles) {
          guest.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
          guest.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
          await sleep(250);
        }
      }
      const videoRect = JSON.parse(await guest.executeJavaScript(
        `JSON.stringify(document.querySelector('video').getBoundingClientRect().toJSON())`
      ));
      await guest.sendInputEvent({
        type: 'mouseMove',
        x: Math.round(videoRect.left + videoRect.width / 2),
        y: Math.round(videoRect.top + videoRect.height / 2),
      });
      await sleep(350);
      const buttonRect = JSON.parse(await guest.executeJavaScript(
        `JSON.stringify(document.getElementById('playback-btn').getBoundingClientRect().toJSON())`
      ));
      const buttonX = Math.round(buttonRect.left + buttonRect.width / 2);
      const buttonY = Math.round(buttonRect.top + buttonRect.height / 2);
      await guest.sendInputEvent({ type: 'mouseMove', x: buttonX, y: buttonY });
      await sleep(200);
      await guest.sendInputEvent({ type: 'mouseDown', x: buttonX, y: buttonY, button: 'left', clickCount: 1 });
      await guest.sendInputEvent({ type: 'mouseUp', x: buttonX, y: buttonY, button: 'left', clickCount: 1 });
      await sleep(450);
      focusButtonProbe.clicked = JSON.parse(await guest.executeJavaScript(`JSON.stringify({
        activeId: document.activeElement ? document.activeElement.id : '',
        activeTag: document.activeElement ? document.activeElement.tagName : '',
        menuOpen: !document.getElementById('playback-menu').classList.contains('hidden'),
        paused: document.querySelector('video').paused,
        keys: window.__focusKeys,
      })`));
      guest.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
      guest.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
      await sleep(500);
      focusButtonProbe.spaced = JSON.parse(await guest.executeJavaScript(`JSON.stringify({
        menuOpen: !document.getElementById('playback-menu').classList.contains('hidden'),
        paused: document.querySelector('video').paused,
        keys: window.__focusKeys,
      })`));
      guest.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
      guest.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
      guest.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      guest.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      await sleep(350);
      focusButtonProbe.closed = await guest.executeJavaScript(
        "document.getElementById('playback-menu').classList.contains('hidden')"
      );
    } catch (e) { focusButtonProbe = { error: String(e && e.message || e) }; }
    add('player.focus-mouse', Boolean(focusButtonProbe.clicked && focusButtonProbe.spaced)
      && focusButtonProbe.clicked.menuOpen === true
      && focusButtonProbe.clicked.activeTag === 'BODY'
      && focusButtonProbe.clicked.activeId !== 'playback-btn'
      && focusButtonProbe.spaced.menuOpen === true
      && focusButtonProbe.spaced.paused === false
      && focusButtonProbe.spaced.keys > focusButtonProbe.clicked.keys
      && focusButtonProbe.closed === true, focusButtonProbe);

    let focusNativeProbe = {};
    try {
      const guest = guestWc();
      guest.focus();
      const nativeInfo = JSON.parse(await guest.executeJavaScript(`(() => {
        const v = document.querySelector('video');
        if (!v) return JSON.stringify({ error: 'no video' });
        v.pause();
        v.currentTime = 1;
        v.volume = 0.5;
        window.__nativeKeys = 0;
        window.addEventListener('keydown', () => { window.__nativeKeys += 1; }, true);
        const r = v.getBoundingClientRect();
        return JSON.stringify({ left: r.left, top: r.top, width: r.width, height: r.height, bottom: r.bottom });
      })()`));
      if (nativeInfo.error) throw new Error(nativeInfo.error);
      await guest.sendInputEvent({
        type: 'mouseMove',
        x: Math.round(nativeInfo.left + nativeInfo.width * 0.7),
        y: Math.round(nativeInfo.top + nativeInfo.height * 0.6),
      });
      await sleep(400);
      const timelineX = Math.round(nativeInfo.left + nativeInfo.width * 0.3);
      const timelineY = Math.round(nativeInfo.bottom - 16);
      await guest.sendInputEvent({ type: 'mouseMove', x: timelineX, y: timelineY });
      await sleep(350);
      focusNativeProbe.before = JSON.parse(await guest.executeJavaScript(`JSON.stringify({
        time: document.querySelector('video').currentTime,
        paused: document.querySelector('video').paused,
        keys: window.__nativeKeys,
      })`));
      await guest.sendInputEvent({ type: 'mouseDown', x: timelineX, y: timelineY, button: 'left', clickCount: 1 });
      await guest.sendInputEvent({ type: 'mouseUp', x: timelineX, y: timelineY, button: 'left', clickCount: 1 });
      await sleep(500);
      focusNativeProbe.clicked = JSON.parse(await guest.executeJavaScript(`JSON.stringify({
        activeTag: document.activeElement ? document.activeElement.tagName : '',
        time: document.querySelector('video').currentTime,
        paused: document.querySelector('video').paused,
        keys: window.__nativeKeys,
      })`));
      guest.sendInputEvent({ type: 'keyDown', keyCode: 'Up' });
      guest.sendInputEvent({ type: 'keyUp', keyCode: 'Up' });
      await sleep(400);
      focusNativeProbe.afterUp = JSON.parse(await guest.executeJavaScript(`JSON.stringify({
        volume: document.querySelector('video').volume,
        keys: window.__nativeKeys,
        activeTag: document.activeElement ? document.activeElement.tagName : '',
      })`));
    } catch (e) { focusNativeProbe = { error: String(e && e.message || e) }; }
    add('player.focus-native', Boolean(focusNativeProbe.before && focusNativeProbe.clicked && focusNativeProbe.afterUp)
      && focusNativeProbe.clicked.activeTag !== 'VIDEO'
      && focusNativeProbe.afterUp.activeTag !== 'VIDEO'
      && Math.abs(focusNativeProbe.clicked.time - focusNativeProbe.before.time) > 0.4
      && focusNativeProbe.afterUp.keys > focusNativeProbe.before.keys
      && Math.abs(focusNativeProbe.afterUp.volume - 0.6) < 0.02, focusNativeProbe);

    try {
      await guestWc().executeJavaScript(`(() => { const v = document.querySelector('video'); if (v) v.pause(); return true; })()`);
      await sleep(500);
      clearWatchPosition(auditFileKey);
    } catch { /* ignore */ }

    /* ---------- 7b2) Player: square video layout ---------- */
    let squareServer = null;
    let squareFile = '';
    try {
      const http = require('node:http');
      squareFile = path.join(app.getPath('temp'), `bv-audit-square-${Date.now()}.mp4`);
      const generated = FFMPEG_DIR ? await runFfmpeg(path.join(FFMPEG_DIR, 'ffmpeg'), [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=size=240x240:rate=15',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=22050',
        '-t', '1.5',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '16k', '-shortest', squareFile,
      ]) : false;
      if (!generated || !fs.existsSync(squareFile)) throw new Error('Could not create the square test video');
      const squareData = fs.readFileSync(squareFile);
      squareServer = http.createServer((req, res) => {
        const reqUrl = new URL(req.url, 'http://127.0.0.1');
        if (reqUrl.pathname !== '/square.mp4') { res.writeHead(404); res.end(); return; }
        const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Math.min(Number(m[2]), squareData.length - 1) : squareData.length - 1;
        if (!Number.isFinite(start) || start < 0 || start > end) { res.writeHead(416); res.end(); return; }
        const partial = Boolean(m);
        res.writeHead(partial ? 206 : 200, {
          'content-type': 'video/mp4',
          'accept-ranges': 'bytes',
          'content-length': end - start + 1,
          ...(partial ? { 'content-range': `bytes ${start}-${end}/${squareData.length}` } : {}),
        });
        if (req.method === 'HEAD') { res.end(); return; }
        res.end(squareData.subarray(start, end + 1));
      });
      const squarePort = await new Promise((resolve) => {
        squareServer.listen(0, '127.0.0.1', () => resolve(squareServer.address().port));
      });
      const squareKey = `audit-square-${auditStamp}`;
      const squarePlayer = 'file://' + path.join(UI_DIR, 'player.html')
        + '?src=' + encodeURIComponent(`http://127.0.0.1:${squarePort}/square.mp4`)
        + '&type=file&direct=1&title=' + encodeURIComponent('Square layout')
        + '&key=' + encodeURIComponent(squareKey) + '&t=' + MEDIA_TOKEN;
      await view(squarePlayer);
      await sleep(4000);
      const squareProbe = await guestWc().executeJavaScript(`(async () => {
        const v = document.querySelector('video');
        const wrap = document.getElementById('video-wrap');
        if (!v || !wrap) return { error: 'missing video' };
        for (let i = 0; i < 40; i += 1) {
          if (v.readyState >= 1 && v.videoWidth > 0) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        const vr = v.getBoundingClientRect();
        const wr = wrap.getBoundingClientRect();
        return {
          width: v.videoWidth, height: v.videoHeight,
          video: { left: vr.left, top: vr.top, right: vr.right, bottom: vr.bottom, width: vr.width, height: vr.height },
          wrap: { left: wr.left, top: wr.top, right: wr.right, bottom: wr.bottom, width: wr.width, height: wr.height },
          objectFit: getComputedStyle(v).objectFit,
        };
      })()`);
      add('player.square-layout', squareProbe.width === 240 && squareProbe.height === 240
        && squareProbe.video.left >= squareProbe.wrap.left - 1
        && squareProbe.video.right <= squareProbe.wrap.right + 1
        && squareProbe.video.top >= squareProbe.wrap.top - 1
        && squareProbe.video.bottom <= squareProbe.wrap.bottom + 1
        && Math.abs(squareProbe.video.width - squareProbe.wrap.width) <= 2
        && Math.abs(squareProbe.video.height - squareProbe.wrap.height) <= 2
        && squareProbe.objectFit === 'contain', squareProbe);
      try {
        await guestWc().executeJavaScript('(() => { const v = document.querySelector("video"); if (v) v.pause(); return true; })()');
        await sleep(300);
        clearWatchPosition(squareKey);
      } catch { /* ignore */ }
    } catch (e) {
      add('player.square-layout', false, { error: String((e && e.message) || e).slice(0, 200) });
    } finally {
      try { if (squareServer && squareServer.closeAllConnections) squareServer.closeAllConnections(); } catch { /* ignore */ }
      try { if (squareServer) squareServer.close(); } catch { /* ignore */ }
      try { if (squareFile) fs.rmSync(squareFile, { force: true }); } catch { /* ignore */ }
    }

    /* ---------- 7c) Player: local DASH stream ---------- */
    let dashServer = null;
    const dashKey = `audit-dash-${auditStamp}`;
    const originalDashRate = settings.playbackRate;
    try {
      const http = require('node:http');
      const dashDir = path.join(APP_ROOT, 'test', 'dash');
      const dashTypes = { '.mpd': 'application/dash+xml', '.m4s': 'video/iso.segment' };
      dashServer = http.createServer((req, res) => {
        const reqUrl = new URL(req.url, 'http://127.0.0.1');
        const name = decodeURIComponent(reqUrl.pathname.slice(1));
        if (!/^(?:manifest\.mpd|init-[0-2]\.m4s|chunk-[0-2]-\d{5}\.m4s)$/.test(name)) {
          res.writeHead(404);
          res.end();
          return;
        }
        let data;
        try { data = fs.readFileSync(path.join(dashDir, name)); } catch {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'content-type': dashTypes[path.extname(name)] || 'application/octet-stream',
          'content-length': data.length,
          'accept-ranges': 'bytes',
          'cache-control': 'no-store',
        });
        res.end(data);
      });
      const dashPort = await new Promise((resolve) => {
        dashServer.listen(0, '127.0.0.1', () => resolve(dashServer.address().port));
      });
      const dashBase = `http://127.0.0.1:${dashPort}/`;
      const dashPlayer = 'file://' + path.join(UI_DIR, 'player.html')
        + '?src=' + encodeURIComponent(dashBase + 'manifest.mpd')
        + '&type=dash&ref=' + encodeURIComponent(dashBase)
        + '&title=' + encodeURIComponent('DASH audit')
        + '&key=' + encodeURIComponent(dashKey)
        + '&t=' + MEDIA_TOKEN;
      await view(dashPlayer);
      let dashProbe = {};
      for (let i = 0; i < 80; i += 1) {
        await sleep(250);
        try {
          dashProbe = await guestWc().executeJavaScript(`(async () => {
            const v = document.querySelector('video');
            if (!v) return {};
            const started = !v.paused && v.currentTime > 0;
            const beforeSeek = Math.round(v.currentTime * 10) / 10;
            if (!started) {
              return {
                started,
                ready: v.readyState,
                width: v.videoWidth,
                duration: Math.round(v.duration),
                message: document.getElementById('msg').classList.contains('show')
                  ? document.getElementById('msg-title').textContent : '',
              };
            }
            v.currentTime = 12;
            await new Promise((r) => setTimeout(r, 1200));
            return {
              started,
              ready: v.readyState,
              width: v.videoWidth,
              duration: Math.round(v.duration),
              beforeSeek,
              afterSeek: Math.round(v.currentTime * 10) / 10,
              engine: Boolean(window.shaka && window.shaka.Player),
              message: document.getElementById('msg').classList.contains('show')
                ? document.getElementById('msg-title').textContent : '',
            };
          })()`);
        } catch (e) { dashProbe = { error: String(e && e.message || e).slice(0, 160) }; }
        if (dashProbe && dashProbe.started && dashProbe.afterSeek !== undefined) break;
        if (dashProbe && dashProbe.message) break;
      }
      add('player.dash', dashProbe.started === true && Number(dashProbe.width) > 0
        && Number(dashProbe.duration) >= 20 && dashProbe.engine === true, dashProbe);

      const controlNames = ['player.audio', 'player.speed', 'player.speed-persist', 'player.pip'];
      const controlDone = new Set();
      const control = (name, ok, detail) => {
        controlDone.add(name);
        add(name, Boolean(ok), detail || {});
      };
      const dashPersistKey = `${dashKey}-persist`;
      try {
        await guestWc().executeJavaScript("document.getElementById('playback-btn').click(); true", true);
        await sleep(400);
        const menu = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify((() => ({
          open: !document.getElementById('playback-menu').classList.contains('hidden'),
          audio: [...document.querySelectorAll('#playback-list [data-audio-language]')].map((b) => ({
            lang: b.dataset.audioLanguage,
            label: b.textContent.trim(),
            checked: b.getAttribute('aria-checked') === 'true',
          })),
          rates: [...document.querySelectorAll('#playback-list .rate-chip')].map((b) => b.dataset.rate),
        }))())`));
        if (menu.open && menu.audio.length >= 2) {
          await guestWc().executeJavaScript(`(() => {
            const item = document.querySelector('#playback-list [data-audio-language="ar"]');
            if (item) item.click();
            return true;
          })()`, true);
          let audioState = {};
          for (let i = 0; i < 30; i += 1) {
            await sleep(250);
            audioState = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify((() => {
              try {
                return {
                  active: (shakaPlayer.getAudioTracks() || []).filter((t) => t.active).map((t) => t.language),
                  checked: Boolean(document.querySelector('#playback-list [data-audio-language="ar"][aria-checked="true"]')),
                };
              } catch (e) { return { error: String((e && e.message) || e) }; }
            })())`));
            if (Array.isArray(audioState.active) && audioState.active.includes('ar')) break;
          }
          control('player.audio', Array.isArray(audioState.active) && audioState.active.includes('ar')
            && audioState.checked === true, { menu: menu.audio, state: audioState });
        } else {
          control('player.audio', false, { menu });
        }
        let speedState = {};
        if (menu.open) {
          await guestWc().executeJavaScript(`(() => {
            const chip = document.querySelector('#playback-list .rate-chip[data-rate="1.5"]');
            if (chip) chip.click();
            return true;
          })()`, true);
          await sleep(600);
          speedState = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify((() => {
            const v = document.querySelector('video');
            return {
              rate: v ? v.playbackRate : 0,
              checked: Boolean(document.querySelector('#playback-list .rate-chip[data-rate="1.5"][aria-checked="true"]')),
              open: !document.getElementById('playback-menu').classList.contains('hidden'),
            };
          })())`));
        }
        let storedRate = null;
        for (let i = 0; i < 20; i += 1) {
          try { storedRate = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')).playbackRate; } catch { /* ignore */ }
          if (Math.abs(Number(storedRate) - 1.5) < 0.01) break;
          await sleep(150);
        }
        control('player.speed', menu.open === true && menu.rates.length >= 5
          && Math.abs(Number(speedState.rate) - 1.5) < 0.01
          && speedState.checked === true && Number(storedRate) === 1.5,
        { menu: menu.rates, state: speedState, stored: storedRate });

        const persistPlayer = 'file://' + path.join(UI_DIR, 'player.html')
          + '?src=' + encodeURIComponent(dashBase + 'manifest.mpd')
          + '&type=dash&ref=' + encodeURIComponent(dashBase)
          + '&title=' + encodeURIComponent('DASH controls audit')
          + '&key=' + encodeURIComponent(dashPersistKey)
          + '&t=' + MEDIA_TOKEN;
        await view(persistPlayer);
        let persisted = {};
        for (let i = 0; i < 80; i += 1) {
          await sleep(250);
          persisted = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify((() => {
            const v = document.querySelector('video');
            if (!v) return {};
            return {
              rate: v.playbackRate,
              playing: !v.paused && v.currentTime > 0,
              ready: v.readyState,
              message: document.getElementById('msg').classList.contains('show')
                ? document.getElementById('msg-title').textContent : '',
            };
          })())`));
          if (persisted.playing && Math.abs(Number(persisted.rate) - 1.5) < 0.01) break;
        }
        control('player.speed-persist', Math.abs(Number(persisted.rate) - 1.5) < 0.01, persisted);

        const pipSupport = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify({
          enabled: document.pictureInPictureEnabled === true,
          hidden: document.getElementById('pip-btn').classList.contains('hidden'),
        })`));
        if (pipSupport.enabled && !pipSupport.hidden) {
          await guestWc().executeJavaScript("document.getElementById('pip-btn').click(); true", true);
          await sleep(1000);
          const entered = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify({
            isPip: document.pictureInPictureElement === document.querySelector('video'),
            pressed: document.getElementById('pip-btn').getAttribute('aria-pressed'),
          })`));
          await guestWc().executeJavaScript("document.exitPictureInPicture().catch(() => {}); true", true);
          await sleep(600);
          const exited = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify({
            isPip: document.pictureInPictureElement === document.querySelector('video'),
          })`));
          control('player.pip', entered.isPip === true && entered.pressed === 'true'
            && exited.isPip === false, { support: pipSupport, entered, exited });
        } else {
          control('player.pip', pipSupport.hidden === true,
            { support: pipSupport, skipped: 'picture-in-picture unavailable' });
        }
        clearWatchPosition(dashPersistKey);
      } catch (e) {
        for (const name of controlNames) {
          if (!controlDone.has(name)) control(name, false, { error: String((e && e.message) || e).slice(0, 160) });
        }
      }
      for (const name of controlNames) {
        if (!controlDone.has(name)) control(name, false, { error: 'control test did not run' });
      }

      try {
        clearWatchPosition(dashKey);
        await view(dashPlayer);
        let audioRestore = {};
        for (let i = 0; i < 100; i += 1) {
          await sleep(250);
          try {
            audioRestore = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify((() => {
              let tracks = [];
              try { tracks = shakaPlayer ? (shakaPlayer.getAudioTracks() || []) : []; } catch (e) { tracks = []; }
              const v = document.querySelector('video');
              return {
                ready: v ? v.readyState : -1,
                active: tracks.filter((track) => track.active).map((track) => String(track.language || '')),
                error: document.getElementById('msg').classList.contains('show')
                  ? document.getElementById('msg-title').textContent : '',
              };
            })())`));
          } catch (e) { audioRestore = { error: String((e && e.message) || e).slice(0, 160) }; }
          if (Array.isArray(audioRestore.active) && audioRestore.active.includes('ar')) break;
          if (audioRestore.error) break;
        }
        const storedAudio = getPlayerPrefs(dashKey);
        add('player.audio-pref', Boolean(storedAudio && storedAudio.audio
          && storedAudio.audio.language === 'ar')
          && Array.isArray(audioRestore.active) && audioRestore.active.includes('ar'), {
          stored: storedAudio,
          restored: audioRestore,
        });
      } catch (e) {
        add('player.audio-pref', false, { error: String((e && e.message) || e).slice(0, 160) });
      }

      await guestWc().executeJavaScript(`(() => { const v = document.querySelector('video'); if (v) v.pause(); return true; })()`).catch(() => {});
      await sleep(500);
      clearWatchPosition(dashKey);
    } catch (e) {
      add('player.dash', false, { error: String((e && e.message) || e).slice(0, 160) });
    } finally {
      try { if (dashServer && dashServer.closeAllConnections) dashServer.closeAllConnections(); } catch { /* ignore */ }
      try { if (dashServer) dashServer.close(); } catch { /* ignore */ }
      settings.playbackRate = originalDashRate;
      saveSettings();
      try { setPlayerPrefs(dashKey, { audio: null }); } catch { /* ignore */ }
    }

    /* ---------- 7c-2) Player: HLS TS segments disguised with a BMP header ---------- */
    let hlsBmpServer = null;
    const hlsBmpKey = `audit-hls-bmp-${auditStamp}`;
    try {
      const http = require('node:http');
      const hlsBmpDir = path.join(APP_ROOT, 'test', 'hls-bmp');
      hlsBmpServer = http.createServer((req, res) => {
        const reqUrl = new URL(req.url, 'http://127.0.0.1');
        const name = decodeURIComponent(reqUrl.pathname.slice(1));
        if (!/^(?:playlist\.m3u8|seg-\d{3})$/.test(name)) {
          res.writeHead(404);
          res.end();
          return;
        }
        let data;
        try { data = fs.readFileSync(path.join(hlsBmpDir, name)); } catch {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'content-type': name === 'playlist.m3u8'
            ? 'application/vnd.apple.mpegurl' : 'image/bmp',
          'content-length': data.length,
          'cache-control': 'no-store',
        });
        res.end(data);
      });
      const hlsBmpPort = await new Promise((resolve) => {
        hlsBmpServer.listen(0, '127.0.0.1', () => resolve(hlsBmpServer.address().port));
      });
      const hlsBmpBase = `http://127.0.0.1:${hlsBmpPort}/`;
      const hlsBmpPlayer = 'file://' + path.join(UI_DIR, 'player.html')
        + '?src=' + encodeURIComponent(hlsBmpBase + 'playlist.m3u8')
        + '&type=hls&ref=' + encodeURIComponent(hlsBmpBase)
        + '&title=' + encodeURIComponent('Disguised TS audit')
        + '&key=' + encodeURIComponent(hlsBmpKey)
        + '&t=' + MEDIA_TOKEN;
      await view(hlsBmpPlayer);
      let bmpProbe = {};
      for (let i = 0; i < 80; i += 1) {
        await sleep(250);
        try {
          bmpProbe = await guestWc().executeJavaScript(`(() => {
            const v = document.querySelector('video');
            if (!v) return {};
            return {
              playing: !v.paused && v.currentTime > 0,
              ready: v.readyState,
              width: v.videoWidth,
              duration: Math.round(v.duration),
              engine: Boolean(window.shaka && window.shaka.Player),
              message: document.getElementById('msg').classList.contains('show')
                ? document.getElementById('msg-title').textContent : '',
            };
          })()`);
        } catch (e) { bmpProbe = { error: String(e && e.message || e).slice(0, 160) }; }
        if (bmpProbe && bmpProbe.playing && bmpProbe.width > 0) break;
        if (bmpProbe && bmpProbe.message) break;
      }
      add('player.hls-disguised', bmpProbe.playing === true && Number(bmpProbe.width) > 0
        && Number(bmpProbe.duration) >= 14 && bmpProbe.engine === true, bmpProbe);
      await guestWc().executeJavaScript(`(() => { const v = document.querySelector('video'); if (v) v.pause(); return true; })()`).catch(() => {});
      await sleep(500);
      clearWatchPosition(hlsBmpKey);
    } catch (e) {
      add('player.hls-disguised', false, { error: String((e && e.message) || e).slice(0, 160) });
    } finally {
      try { if (hlsBmpServer && hlsBmpServer.closeAllConnections) hlsBmpServer.closeAllConnections(); } catch { /* ignore */ }
      try { if (hlsBmpServer) hlsBmpServer.close(); } catch { /* ignore */ }
    }

    /* ---------- 7c-2b) Player: media requests keep the page identity ---------- */
    let uaServer = null;
    try {
      const http = require('node:http');
      const uaDir = path.join(APP_ROOT, 'test', 'hls-bmp');
      const seenPlaylistUa = { browser: [], chrome: [] };
      const uaTraffic = { browser: [], chrome: [] };
      uaServer = http.createServer((req, res) => {
        const reqUrl = new URL(req.url, 'http://127.0.0.1');
        const parts = reqUrl.pathname.split('/').filter(Boolean);
        const mode = parts[0];
        const name = decodeURIComponent(parts[1] || '');
        if (!['browser', 'chrome'].includes(mode) || !/^(?:playlist\.m3u8|seg-\d{3})$/.test(name)) {
          res.writeHead(404);
          res.end();
          return;
        }
        const requestUa = String(req.headers['user-agent'] || '');
        uaTraffic[mode].push({ name, ua: requestUa });
        if (name === 'playlist.m3u8') {
          const ua = requestUa;
          seenPlaylistUa[mode].push(ua);
          const expected = mode === 'browser' ? browsingUa : CHROME_UA;
          if (ua !== expected) {
            res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('identity rejected');
            return;
          }
        }
        let data;
        try { data = fs.readFileSync(path.join(uaDir, name)); } catch {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'content-type': name === 'playlist.m3u8'
            ? 'application/vnd.apple.mpegurl' : 'image/bmp',
          'content-length': data.length,
          'cache-control': 'no-store',
        });
        res.end(data);
      });
      const uaPort = await new Promise((resolve) => {
        uaServer.listen(0, '127.0.0.1', () => resolve(uaServer.address().port));
      });
      const uaBase = `http://127.0.0.1:${uaPort}/`;
      const uaProbe = async (mode, title) => {
        const key = `audit-ua-${mode}-${auditStamp}`;
        const url = 'file://' + path.join(UI_DIR, 'player.html')
          + `?src=${encodeURIComponent(uaBase + mode + '/playlist.m3u8')}`
          + '&type=hls&ref=' + encodeURIComponent(uaBase + mode + '/')
          + '&title=' + encodeURIComponent(title)
          + '&key=' + encodeURIComponent(key)
          + '&t=' + MEDIA_TOKEN;
        await view(url);
        let probe = {};
        for (let i = 0; i < 80; i += 1) {
          await sleep(250);
          try {
            probe = await guestWc().executeJavaScript(`(() => {
              const v = document.querySelector('video');
              if (!v) return {};
              return {
                playing: !v.paused && v.currentTime > 0,
                ready: v.readyState,
                width: v.videoWidth,
                duration: Math.round(v.duration),
                engine: Boolean(window.shaka && window.shaka.Player),
                message: document.getElementById('msg').classList.contains('show')
                  ? document.getElementById('msg-title').textContent : '',
              };
            })()`);
          } catch (e) { probe = { error: String((e && e.message) || e).slice(0, 160) }; }
          if (probe && probe.playing && probe.width > 0) break;
          if (probe && probe.message) break;
        }
        await guestWc().executeJavaScript(`(() => { const v = document.querySelector('video'); if (v) v.pause(); return true; })()`).catch(() => {});
        await sleep(400);
        clearWatchPosition(key);
        return probe;
      };
      const browserProbe = await uaProbe('browser', 'Browser identity audit');
      const chromeProbe = await uaProbe('chrome', 'Chrome identity audit');
      add('player.ua-browser', browserProbe.playing === true && Number(browserProbe.width) > 0
        && seenPlaylistUa.browser.includes(browsingUa),
      { ...browserProbe, sawBrowserUa: seenPlaylistUa.browser.includes(browsingUa), requests: seenPlaylistUa.browser.length });
      add('player.ua-chrome-fallback', chromeProbe.playing === true && Number(chromeProbe.width) > 0
        && seenPlaylistUa.chrome.includes(CHROME_UA),
      { ...chromeProbe, sawChromeUa: seenPlaylistUa.chrome.includes(CHROME_UA), requests: seenPlaylistUa.chrome.length });
      const firstChromeAt = uaTraffic.chrome.findIndex((item) => item.ua === CHROME_UA);
      const cacheReused = firstChromeAt >= 0
        && uaTraffic.chrome.slice(firstChromeAt).every((item) => item.ua === CHROME_UA);
      add('player.profile-cache', chromeProbe.playing === true && cacheReused, {
        firstChromeAt,
        requests: uaTraffic.chrome.slice(0, 14).map((item) => item.name + ':' + (item.ua === CHROME_UA ? 'chrome' : 'other')),
        total: uaTraffic.chrome.length,
      });
    } catch (e) {
      const detail = { error: String((e && e.message) || e).slice(0, 160) };
      add('player.ua-browser', false, detail);
      add('player.ua-chrome-fallback', false, detail);
      add('player.profile-cache', false, detail);
    } finally {
      try { if (uaServer && uaServer.closeAllConnections) uaServer.closeAllConnections(); } catch { /* ignore */ }
      try { if (uaServer) uaServer.close(); } catch { /* ignore */ }
    }

    /* ---------- 7c-2c) Player: Retry gets a fresh link from the source page ---------- */
    let refreshServer = null;
    const refreshKey = `audit-refresh-${auditStamp}`;
    try {
      const http = require('node:http');
      const refreshHlsDir = path.join(APP_ROOT, 'test', 'hls-bmp');
      let refreshPageHits = 0;
      refreshServer = http.createServer((req, res) => {
        const reqUrl = new URL(req.url, 'http://127.0.0.1');
        if (reqUrl.pathname === '/refresh-page.html') {
          refreshPageHits += 1;
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end('<!doctype html><html><head><meta charset="utf-8"><title>Refresh audit page</title></head>'
            + '<body><script>fetch("/stream/playlist.m3u8").catch(function () {});</script></body></html>');
          return;
        }
        if (reqUrl.pathname === '/expired.m3u8') {
          res.writeHead(403, { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' });
          res.end('expired signed link');
          return;
        }
        const streamName = /^\/stream\/(playlist\.m3u8|seg-\d{3})$/.exec(reqUrl.pathname);
        if (streamName) {
          let data;
          try { data = fs.readFileSync(path.join(refreshHlsDir, streamName[1])); } catch {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, {
            'content-type': streamName[1] === 'playlist.m3u8'
              ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
            'content-length': data.length,
            'cache-control': 'no-store',
          });
          res.end(data);
          return;
        }
        res.writeHead(404);
        res.end();
      });
      const refreshPort = await new Promise((resolve) => {
        refreshServer.listen(0, '127.0.0.1', () => resolve(refreshServer.address().port));
      });
      const refreshBase = `http://127.0.0.1:${refreshPort}/`;
      const refreshPageUrl = refreshBase + 'refresh-page.html';
      const refreshOldSrc = refreshBase + 'expired.m3u8';
      const refreshPlayer = 'file://' + path.join(UI_DIR, 'player.html')
        + '?src=' + encodeURIComponent(refreshOldSrc)
        + '&type=hls&ref=' + encodeURIComponent(refreshBase)
        + '&page=' + encodeURIComponent(refreshPageUrl)
        + '&title=' + encodeURIComponent('Refresh audit page')
        + '&key=' + encodeURIComponent(refreshKey)
        + '&t=' + MEDIA_TOKEN;
      await view(refreshPlayer);
      let refreshErrorShown = false;
      let refreshButton = false;
      for (let i = 0; i < 80; i += 1) {
        await sleep(250);
        try {
          const state = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify({
            error: document.getElementById('msg').classList.contains('show'),
            button: Boolean(document.getElementById('msg-retry')),
          })`));
          refreshButton = refreshButton || state.button;
          if (state.error) { refreshErrorShown = true; break; }
        } catch { /* ignore */ }
      }
      if (!refreshButton) throw new Error('retry button not available');
      await guestWc().executeJavaScript("document.getElementById('msg-retry').click(); true", true);
      let refreshedUrl = '';
      for (let i = 0; i < 160; i += 1) {
        await sleep(250);
        refreshedUrl = await ui("document.getElementById('view').getURL()");
        if (String(refreshedUrl).includes('player.html') && String(refreshedUrl).includes('resume=1')) break;
      }
      let refreshedParams = null;
      try { refreshedParams = new URL(refreshedUrl).searchParams; } catch { /* ignore */ }
      let refreshedProbe = {};
      for (let i = 0; i < 100; i += 1) {
        await sleep(250);
        try {
          refreshedProbe = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify((() => {
            const v = document.querySelector('video');
            return {
              playing: Boolean(v && !v.paused && v.currentTime > 0),
              width: v ? v.videoWidth : 0,
              title: document.getElementById('title') ? document.getElementById('title').textContent : '',
              error: document.getElementById('msg').classList.contains('show')
                ? document.getElementById('msg-title').textContent : '',
            };
          })())`));
        } catch { /* ignore */ }
        if (refreshedProbe.playing && refreshedProbe.width > 0) break;
        if (refreshedProbe.error) break;
      }
      add('player.refresh-link', refreshPageHits >= 1 && Boolean(refreshedParams)
        && String(refreshedUrl).includes('player.html')
        && refreshedParams.get('resume') === '1'
        && refreshedParams.get('key') === refreshKey
        && refreshedParams.get('page') === refreshPageUrl
        && refreshedParams.get('src') === refreshBase + 'stream/playlist.m3u8'
        && refreshedProbe.title === 'Refresh audit page'
        && refreshedProbe.playing === true, {
        pageHits: refreshPageHits,
        errorShown: refreshErrorShown,
        url: refreshedUrl,
        probe: refreshedProbe,
      });
      await guestWc().executeJavaScript(`(() => { const v = document.querySelector('video'); if (v) v.pause(); return true; })()`).catch(() => {});
      await sleep(400);
    } catch (e) {
      add('player.refresh-link', false, { error: String((e && e.message) || e).slice(0, 160) });
    } finally {
      try { clearWatchPosition(refreshKey); } catch { /* ignore */ }
      try { if (refreshServer && refreshServer.closeAllConnections) refreshServer.closeAllConnections(); } catch { /* ignore */ }
      try { if (refreshServer) refreshServer.close(); } catch { /* ignore */ }
    }

    /* ---------- 7c-3) Player: a 404 shows a message instead of a black screen ---------- */
    await view('file://' + path.join(UI_DIR, 'player.html')
      + '?src=' + encodeURIComponent('https://test-streams.mux.dev/x36xhzz/nope.m3u8')
      + '&type=hls&t=' + MEDIA_TOKEN);
    await sleep(6000);
    let errMsg = '';
    try {
      errMsg = await guestWc().executeJavaScript(
        "document.getElementById('msg').classList.contains('show') ? document.getElementById('msg-title').textContent : ''"
      );
    } catch { /* ignore */ }
    add('player.error-ui', String(errMsg).length > 0, { message: errMsg });
    let errorUi = {};
    try {
      errorUi = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify((() => {
        const d = document.getElementById('msg-details');
        return {
          shown: document.getElementById('msg').classList.contains('show'),
          tag: d ? d.tagName : '',
          open: d ? d.open : null,
          hidden: d ? d.classList.contains('hidden') : null,
          detailLength: (document.getElementById('msg-url').textContent || '').length,
        };
      })())`));
    } catch (e) { errorUi = { error: String((e && e.message) || e) }; }
    add('player.error-details', errorUi.shown === true && errorUi.tag === 'DETAILS'
      && errorUi.open === false && errorUi.hidden === false && errorUi.detailLength > 0, errorUi);

    /* ---------- 7d) Proxy protection ---------- */
    await view('file://' + path.join(APP_ROOT, 'test', 'ads.html'));
    await sleep(1500);
    let proxyStatus = null;
    try {
      proxyStatus = await guestWc().executeJavaScript(`
        fetch('bvmedia://media/?u=' + encodeURIComponent('https://example.com/'))
          .then(r => 'status:' + r.status).catch(e => 'blocked:' + e.message)
      `);
    } catch (e) { proxyStatus = 'blocked:' + e.message; }
    add('security.proxy-token', String(proxyStatus).startsWith('blocked') || String(proxyStatus) === 'status:403', { result: proxyStatus });

    /* ---------- 7e) Cookie export ---------- */
    try {
      const ses = session.fromPartition(PARTITION);
      await ses.cookies.set({ url: 'https://example.com/', name: 'bv_test', value: 'ok', expirationDate: Math.floor(Date.now() / 1000) + 3600 });
      const cf = await exportCookies('https://example.com/');
      let content = '';
      if (cf) { content = await fsp.readFile(cf, 'utf8'); await fsp.unlink(cf).catch(() => {}); }
      add('cookies.export', content.includes('bv_test'), { hasNetscapeHeader: content.startsWith('# Netscape') });
      await ses.cookies.remove('https://example.com/', 'bv_test');
    } catch (e) {
      add('cookies.export', false, { error: String(e.message) });
    }

    /* ---------- 7f) Downloads UI ---------- */
    const dlDom = await ui("document.querySelectorAll('.dl-item').length");
    add('ui.download-rows', Number(dlDom) >= 4, { rows: dlDom });
    const watchOk = await ui(`(async () => {
      const card = document.querySelector('.card');
      if (!card) return false;
      const btn = card.querySelector('.btn.watch');
      if (!btn) return false;
      const view = document.getElementById('view');
      const before = view.getURL();
      btn.click();
      await new Promise((r) => setTimeout(r, 1800));
      const after = view.getURL();
      return after.includes('player.html') && after !== before;
    })()`);
    add('ui.watch-button', watchOk === true);

    const cleanCardProbe = await ui(`(async () => {
      const active = document.querySelector('.card.clean-active');
      const btn = active ? active.querySelector('.btn.watch') : null;
      const span = btn ? btn.querySelector('span') : null;
      const icon = btn ? btn.querySelector('use') : null;
      const view = document.getElementById('view');
      const url = view.getURL();
      const result = {
        urlIsPlayer: url.includes('player.html'),
        hasSid: /[?&]sid=/.test(url),
        activeId: active ? active.dataset.id : '',
        activeCount: document.querySelectorAll('.card.clean-active').length,
        labelKey: span ? span.getAttribute('data-i18n') : '',
        label: span ? span.textContent.trim() : '',
        titleKey: btn ? btn.getAttribute('data-i18n-title') : '',
        disabled: btn ? btn.disabled === true : false,
        icon: icon ? icon.getAttribute('href') : '',
        buttonActive: Boolean(btn && btn.classList.contains('clean-active')),
        othersNormal: [...document.querySelectorAll('.card:not(.clean-active) .btn.watch')].every((b) => {
          const label = b.querySelector('span');
          const use = b.querySelector('use');
          return !b.disabled && label && label.getAttribute('data-i18n') === 'card.watchClean'
            && use && use.getAttribute('href') === '#i-play';
        }),
      };
      const back = document.getElementById('btn-back');
      if (back) back.click(); else { window.blobVideo.allowNavigation(); view.goBack(); }
      for (let i = 0; i < 40 && view.getURL().includes('player.html'); i++) await new Promise((r) => setTimeout(r, 100));
      await new Promise((r) => setTimeout(r, 500));
      const backCard = [...document.querySelectorAll('.card')].find((c) => c.dataset.id === result.activeId) || null;
      const backBtn = backCard ? backCard.querySelector('.btn.watch') : null;
      const backSpan = backBtn ? backBtn.querySelector('span') : null;
      const backIcon = backBtn ? backBtn.querySelector('use') : null;
      result.backUrl = view.getURL();
      result.reverted = Boolean(backBtn && !backBtn.disabled
        && backSpan && backSpan.getAttribute('data-i18n') === 'card.watchClean'
        && backIcon && backIcon.getAttribute('href') === '#i-play'
        && !document.querySelector('.card.clean-active'));
      return result;
    })()`);
    add('ui.clean-card-active', cleanCardProbe.urlIsPlayer === true && cleanCardProbe.hasSid === true
      && Boolean(cleanCardProbe.activeId) && cleanCardProbe.activeCount === 1
      && cleanCardProbe.labelKey === 'card.watchingClean' && cleanCardProbe.label.length > 0
      && cleanCardProbe.titleKey === 'card.watchingTitle' && cleanCardProbe.disabled === true
      && cleanCardProbe.icon === '#i-check' && cleanCardProbe.buttonActive === true
      && cleanCardProbe.othersNormal === true, cleanCardProbe);
    add('ui.clean-card-revert', cleanCardProbe.reverted === true && cleanCardProbe.backUrl.includes('player.html') === false, cleanCardProbe);

    let cacheResult = null;
    try {
      cacheResult = await ui("window.blobVideo.clearCache({ cookies: false })");
    } catch (e) { cacheResult = { error: String(e && e.message) }; }
    add('ui.cache-clear', Boolean(cacheResult && cacheResult.ok === true), cacheResult || {});

    const pastToggle = await ui("Boolean(document.getElementById('past-toggle'))");
    add('ui.past-toggle', pastToggle === true);

    // Bookmarks: add through the UI, then remove
    let bmResult = {};
    try {
      bmResult = await ui(`(async () => {
        const btn = document.getElementById('btn-bookmark');
        const before = document.querySelectorAll('.bm').length;
        const toggled = await window.blobVideo.toggleBookmark({ url: 'https://example.com/', title: 'Example' });
        const list = await window.blobVideo.bookmarks();
        const chip = (await new Promise((r) => setTimeout(r, 300)), document.querySelectorAll('.bm').length);
        const removed = await window.blobVideo.toggleBookmark({ url: 'https://example.com/', title: 'Example' });
        return { before, added: toggled.added, count: list.length, chips: chip, removed: removed.added, star: Boolean(btn) };
      })()`);
    } catch (e) { bmResult = { error: String(e && e.message) }; }
    add('ui.bookmarks', bmResult.star === true && bmResult.added === true && bmResult.count >= 1 && bmResult.removed === false, bmResult);

    const cardCount = await ui("document.querySelectorAll('.card').length");
    const visible = [...streams.values()].filter((s) => !s.hidden).length;
    add('ui.stream-cards', Number(cardCount) >= 1 && Number(cardCount) <= visible, { cards: cardCount, visible });
    const cleanWatch = await ui(`(() => {
      const span = document.querySelector('.card .btn.watch span');
      const btn = document.querySelector('.card .btn.watch');
      return { label: span ? span.textContent.trim() : '', key: span ? span.getAttribute('data-i18n') : '', primary: Boolean(btn && btn.classList.contains('primary')) };
    })()`);
    add('ui.clean-watch-label', cleanWatch.key === 'card.watchClean' && cleanWatch.label.length > 0 && cleanWatch.primary === true, cleanWatch);

    /* ---------- 7g) Player audio/video recording ---------- */
    await view('file://' + path.join(APP_ROOT, 'test', 'selftest.html'));
    await sleep(7000);
    await ui("document.getElementById('btn-record').click()");
    await sleep(5000);
    await ui("document.getElementById('btn-record').click()");
    await sleep(3000);
    const recFiles = fs.readdirSync(auditDir).filter((f) => /^audio\d+\.(webm|mp3|m4a|wav)$/i.test(f) || /^video\d+\.(webm|mkv)$/i.test(f));
    add('record.capture', recFiles.length > 0, { files: recFiles.join(', ') });

    /* ---------- 7h) Auto-split + MP3 format ---------- */
    const origFormat = settings.recordFormat || 'webm';
    const origSplit = settings.splitRecordings === true;
    // Pick MP3 from the visible toolbar menu (tests saving + real conversion)
    await ui(`(() => { const s = document.getElementById('record-format'); s.value = 'mp3'; s.dispatchEvent(new Event('change')); return s.value; })()`);
    await sleep(500);
    // Enable split via the visible button if not already enabled
    if (!origSplit) {
      await ui("document.getElementById('btn-split-toggle').click()");
      await sleep(500);
    }
    await view('file://' + path.join(APP_ROOT, 'test', 'queue.html'));
    await sleep(700);
    await ui("document.getElementById('btn-record').click()");
    await sleep(4200);
    await ui("document.getElementById('btn-record').click()");
    let splitFiles = [];
    for (let i = 0; i < 30; i += 1) {
      await sleep(500);
      splitFiles = fs.readdirSync(auditDir).filter((f) => /^audio\d+-\d+\.mp3$/.test(f));
      if (splitFiles.length >= 2) break;
    }
    let durSum = 0;
    const durations = [];
    for (const f of splitFiles) {
      const d = await mediaDurationSync(path.join(auditDir, f));
      durations.push(Number(d.toFixed(2)));
      durSum += d;
    }
    add('record.split', splitFiles.length >= 2 && durSum > 2.5, { files: splitFiles.join(', '), durations: durations.join(',') });
    // Restore the user's original settings
    await ui(`(() => { const s = document.getElementById('record-format'); s.value = ${JSON.stringify(origFormat)}; s.dispatchEvent(new Event('change')); return s.value; })()`);
    await sleep(400);
    if (!origSplit) {
      await ui("document.getElementById('btn-split-toggle').click()");
      await sleep(400);
    }

    /* ---------- 7i) Language switching ---------- */
    const origLang = settings.lang === 'ar' ? 'ar' : 'en';
    const startLang = await ui("document.documentElement.lang");
    if (startLang !== 'en') {
      await ui("document.getElementById('btn-language').click()");
      await sleep(500);
    }
    await ui("document.getElementById('btn-language').click()");
    await sleep(600);
    const langCode = await ui("document.getElementById('lang-code').textContent");
    await view('file://' + path.join(APP_ROOT, 'src', 'ui', 'start.html'));
    await sleep(900);
    const langUi = await ui(`({
      dir: document.documentElement.dir,
      lang: document.documentElement.lang,
      label: document.querySelector('[data-i18n="record.button"]').textContent,
      guide: document.getElementById('guide-title').textContent,
      version: document.getElementById('brand-version').textContent,
    })`);
    let startLabel = '';
    try {
      startLabel = await ui("document.getElementById('view').executeJavaScript(\"document.querySelector('[data-i18n=\\\"start.search\\\"]') ? document.querySelector('[data-i18n=\\\"start.search\\\"]').textContent : ''\")");
    } catch { /* ignore */ }
    await ui(`(() => { const s = document.getElementById('language-select'); s.value = ${JSON.stringify(origLang)}; s.dispatchEvent(new Event('change')); return true; })()`);
    await sleep(500);
    add('ui.language', langUi.dir === 'rtl' && langUi.lang === 'ar'
      && langUi.label === LOCALES.ar['record.button']
      && langUi.guide === LOCALES.ar['guide.title']
      && startLabel === LOCALES.ar['start.search']
      && langCode === 'AR'
      && String(langUi.version).startsWith('v' + app.getVersion()), { ...langUi, startLabel, langCode });

    /* ---------- 7j) HLS quality variant dedupe ---------- */
    let dedupeServer = null;
    try {
      const http = require('node:http');
      const dedupePort = await new Promise((resolve) => {
        dedupeServer = http.createServer((req, res) => {
          const reqUrl = new URL(req.url, 'http://127.0.0.1');
          if (reqUrl.pathname === '/page.html') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html><title>HLS variant dedupe</title><script>
              (async () => {
                await fetch('/hls/first-token/155_hd720b_playlist.m3u8?t=one').catch(() => {});
                await fetch('/hls/master.m3u8').catch(() => {});
              })();
            </script>`);
            return;
          }
          if (reqUrl.pathname.startsWith('/hls/')
            && String(req.headers['user-agent'] || '') !== browsingUa) {
            res.writeHead(403);
            res.end();
            return;
          }
          if (reqUrl.pathname === '/hls/master.m3u8') {
            res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
            res.end(['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=1247150,RESOLUTION=1280x720', '/hls/second-token/155_hd720b_playlist.m3u8?t=two', ''].join(String.fromCharCode(10)));
            return;
          }
          if (!/\.m3u8$/.test(reqUrl.pathname)) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
          res.end(['#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXTINF:10,', 'segment.ts', '#EXT-X-ENDLIST', ''].join(String.fromCharCode(10)));
        });
        dedupeServer.listen(0, '127.0.0.1', () => resolve(dedupeServer.address().port));
      });
      const dedupePage = `http://127.0.0.1:${dedupePort}/page.html`;
      await view(dedupePage);
      let dedupeState = null;
      for (let i = 0; i < 24; i += 1) {
        await sleep(500);
        const testStreams = [...streams.values()].filter((s) => s.pageUrl === dedupePage);
        const master = testStreams.find((s) => s.kind === 'hls' && s.variants > 0);
        if (master) {
          dedupeState = {
            master: master.id,
            variants: master.variants,
            total: testStreams.length,
            visible: testStreams.filter((s) => !s.hidden).map((s) => s.id),
          };
          break;
        }
      }
      await sleep(700);
      const dedupeUi = await ui(`(() => {
        const groups = [...document.querySelectorAll('#stream-list .group')];
        const group = groups.find((g) => /HLS variant dedupe/.test(g.querySelector('.group-title')?.textContent || ''));
        return { cards: group ? group.querySelectorAll('.card').length : 0 };
      })()`);
      add('sniff.hls-variant-dedupe', Boolean(dedupeState && dedupeState.variants === 1
        && dedupeState.total >= 2
        && dedupeState.visible.length === 1 && dedupeState.visible[0] === dedupeState.master
        && dedupeUi.cards === 1), { ...(dedupeState || {}), ...dedupeUi });
    } catch (e) {
      add('sniff.hls-variant-dedupe', false, { error: String((e && e.message) || e) });
    } finally {
      try { if (dedupeServer) dedupeServer.close(); } catch { /* ignore */ }
    }

    /* ---------- 7j2) HLS alternate audio group stays under the master ---------- */
    let audioGroupServer = null;
    try {
      const http = require('node:http');
      const audioGroupPort = await new Promise((resolve) => {
        audioGroupServer = http.createServer((req, res) => {
          const reqUrl = new URL(req.url, 'http://127.0.0.1');
          if (reqUrl.pathname === '/page.html') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html><title>HLS audio group</title><script>
              (async () => {
                await fetch('/hls/master.m3u8').catch(() => {});
                await fetch('/hls/audio/track-1/audio.m3u8').catch(() => {});
              })();
            </script>`);
            return;
          }
          if (reqUrl.pathname === '/hls/master.m3u8') {
            res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
            res.end(['#EXTM3U', '#EXT-X-VERSION:4',
              '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Default",LANGUAGE="und",AUTOSELECT=YES,DEFAULT=YES,URI="audio/track-1/audio.m3u8"',
              '#EXT-X-STREAM-INF:BANDWIDTH=1247150,RESOLUTION=1280x720,AUDIO="audio"',
              'video/video.m3u8', ''].join(String.fromCharCode(10)));
            return;
          }
          if (/\.m3u8$/.test(reqUrl.pathname)) {
            res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
            res.end(['#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXTINF:10,', 'segment.ts', '#EXT-X-ENDLIST', '']
              .join(String.fromCharCode(10)));
            return;
          }
          res.writeHead(404);
          res.end();
        });
        audioGroupServer.listen(0, '127.0.0.1', () => resolve(audioGroupServer.address().port));
      });
      const audioGroupPage = `http://127.0.0.1:${audioGroupPort}/page.html`;
      await view(audioGroupPage);
      let audioGroupState = null;
      for (let i = 0; i < 24; i += 1) {
        await sleep(500);
        const testStreams = [...streams.values()].filter((s) => s.pageUrl === audioGroupPage);
        const master = testStreams.find((s) => s.kind === 'hls' && s.variants > 0);
        const audio = testStreams.find((s) => s.kind === 'hls' && /\/audio\/track-1\/audio\.m3u8$/.test(s.url));
        if (master && audio) {
          audioGroupState = {
            master: master.id,
            variants: master.variants,
            total: testStreams.length,
            visible: testStreams.filter((s) => !s.hidden).map((s) => s.id),
            audioHidden: audio.hidden === true,
            audioParent: audio.parentId === master.id,
          };
          break;
        }
      }
      await sleep(700);
      const audioGroupUi = await ui(`(() => {
        const group = [...document.querySelectorAll('#stream-list .group')]
          .find((g) => /HLS audio group/.test(g.querySelector('.group-title')?.textContent || ''));
        return { cards: group ? group.querySelectorAll('.card').length : 0 };
      })()`);
      add('sniff.hls-audio-group', Boolean(audioGroupState && audioGroupState.variants === 1
        && audioGroupState.audioHidden === true && audioGroupState.audioParent === true
        && audioGroupState.visible.length === 1 && audioGroupState.visible[0] === audioGroupState.master
        && audioGroupUi.cards === 1), { ...(audioGroupState || {}), ...audioGroupUi });
    } catch (e) {
      add('sniff.hls-audio-group', false, { error: String((e && e.message) || e) });
    } finally {
      try { if (audioGroupServer) audioGroupServer.close(); } catch { /* ignore */ }
    }

    /* ---------- 7k) Updates ---------- */
    let updateServer = null;
    try {
      const http = require('node:http');
      const major = Math.max(0, Number(String(app.getVersion()).split('.')[0]) || 0);
      const fakeLatest = `${major + 1}.0.0`;
      const fakeAssetName = `DAVE-${fakeLatest}-x86_64.AppImage`;
      const fakeAsset = Buffer.alloc(96 * 1024, 0x5a);
      const fakeDigest = crypto.createHash('sha256').update(fakeAsset).digest('hex');
      let updatePort = 0;
      updateServer = http.createServer((req, res) => {
        if (req.url === '/latest') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            tag_name: `v${fakeLatest}`,
            name: `DAVE ${fakeLatest} — Audit update`,
            html_url: 'https://example.com/dave/releases/audit',
            draft: false,
            prerelease: false,
            assets: [{
              name: fakeAssetName,
              browser_download_url: `http://127.0.0.1:${updatePort}/${fakeAssetName}`,
              size: fakeAsset.length,
              digest: `sha256:${fakeDigest}`,
            }],
          }));
          return;
        }
        if (req.url === `/${fakeAssetName}`) {
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': fakeAsset.length });
          res.end(fakeAsset);
          return;
        }
        res.writeHead(404);
        res.end('not found');
      });
      updatePort = await new Promise((resolve) => {
        updateServer.listen(0, '127.0.0.1', () => resolve(updateServer.address().port));
      });
      add('update.version', isNewerVersion(fakeLatest, app.getVersion())
        && !isNewerVersion(app.getVersion(), app.getVersion())
        && !isNewerVersion(app.getVersion(), fakeLatest),
      { current: app.getVersion(), latest: fakeLatest });
      updateState.status = 'idle';
      updateState.latest = null;
      updateState.error = '';
      updateState.downloadError = '';
      updateState.download = null;
      pushUpdateState();
      const checked = await checkForUpdates({ feedUrl: `http://127.0.0.1:${updatePort}/latest` });
      await sleep(350);
      const updateUiProbe = await ui(`(() => ({
        controls: Boolean(document.getElementById('update-bar')
          && document.getElementById('update-download')
          && document.getElementById('update-status')
          && document.getElementById('update-check-btn')
          && document.getElementById('update-download-btn')
          && document.getElementById('update-auto')),
        barHidden: document.getElementById('update-bar').classList.contains('hidden'),
        barText: document.getElementById('update-text').textContent,
        downloadHidden: document.getElementById('update-download').classList.contains('hidden'),
        openHidden: document.getElementById('update-open').classList.contains('hidden'),
        settingsStatus: document.getElementById('update-status').textContent,
        autoChecked: document.getElementById('update-auto').checked
      }))()`);
      add('update.check', checked.status === 'available' && checked.available === true
        && checked.latest && checked.latest.version === fakeLatest
        && updateUiProbe.controls === true && updateUiProbe.barHidden === false
        && String(updateUiProbe.barText).includes(fakeLatest)
        && updateUiProbe.downloadHidden === false && updateUiProbe.openHidden === true
        && String(updateUiProbe.settingsStatus).includes(fakeLatest)
        && updateUiProbe.autoChecked === true,
      { status: checked.status, version: checked.latest && checked.latest.version, ...updateUiProbe });

      // Toggle automatic checks from the Settings dialog.
      await ui("document.getElementById('btn-settings').click(); true");
      await sleep(400);
      const beforeToggle = await ui("document.getElementById('update-auto').checked");
      await ui(`(() => { const box = document.getElementById('update-auto'); box.checked = false; box.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      await sleep(350);
      let savedOff = false;
      try { savedOff = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')).updateCheck === false; } catch { /* ignore */ }
      await ui(`(() => { const box = document.getElementById('update-auto'); box.checked = true; box.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      await sleep(350);
      let savedOn = false;
      try { savedOn = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')).updateCheck === true; } catch { /* ignore */ }
      await ui("document.getElementById('settings-done').click(); true");
      await sleep(250);
      add('update.setting', beforeToggle === true && savedOff && savedOn, { beforeToggle, savedOff, savedOn });

      // Download through the banner's visible button.
      await ui("document.getElementById('update-download').click(); true");
      let result = null;
      for (let i = 0; i < 80; i += 1) {
        await sleep(250);
        if (updateState.status === 'downloaded'
          || (updateState.status === 'available' && updateState.downloadError)) {
          result = updateViewState();
          break;
        }
      }
      await sleep(350);
      let fileStat = null;
      if (result && result.download && result.download.path) {
        try { fileStat = fs.statSync(result.download.path); } catch { /* ignore */ }
      }
      const downloadedUi = await ui(`(() => ({
        barText: document.getElementById('update-text').textContent,
        downloadHidden: document.getElementById('update-download').classList.contains('hidden'),
        openHidden: document.getElementById('update-open').classList.contains('hidden'),
        settingsStatus: document.getElementById('update-status').textContent,
        openSettingsHidden: document.getElementById('update-open-btn').classList.contains('hidden')
      }))()`);
      add('update.download', Boolean(result && result.status === 'downloaded'
        && result.download && result.download.filename === fakeAssetName
        && fileStat && fileStat.size === fakeAsset.length && (fileStat.mode & 0o111) !== 0
        && String(downloadedUi.barText).includes(fakeLatest)
        && downloadedUi.downloadHidden === true && downloadedUi.openHidden === false
        && downloadedUi.openSettingsHidden === false),
      { status: result && result.status, path: result && result.download && result.download.path, ...downloadedUi });

      // A mismatched checksum must be rejected without leaving another copy.
      updateState.latest.asset.digest = `sha256:${'0'.repeat(64)}`;
      updateState.status = 'available';
      updateState.download = null;
      updateState.downloadError = '';
      pushUpdateState();
      await sleep(300);
      await ui("document.getElementById('update-download').click(); true");
      let badResult = null;
      for (let i = 0; i < 80; i += 1) {
        await sleep(250);
        if (updateState.status === 'available' && updateState.downloadError) {
          badResult = updateViewState();
          break;
        }
        if (updateState.status === 'downloaded') {
          badResult = updateViewState();
          break;
        }
      }
      await sleep(300);
      const updateFiles = fs.readdirSync(auditDir)
        .filter((f) => f.startsWith(`DAVE-${fakeLatest}-`) && f.endsWith('.AppImage'));
      add('update.checksum', Boolean(badResult && badResult.status === 'available'
        && badResult.downloadError && updateFiles.length === 1),
      { status: badResult && badResult.status, error: badResult && badResult.downloadError, files: updateFiles.join(', ') });
      updateState.latest.asset.digest = `sha256:${fakeDigest}`;
    } catch (e) {
      add('update.error', false, { error: String((e && e.message) || e) });
    } finally {
      updateState.status = 'idle';
      updateState.latest = null;
      updateState.error = '';
      updateState.downloadError = '';
      updateState.download = null;
      pushUpdateState();
      try { if (updateServer) updateServer.close(); } catch { /* ignore */ }
    }

    /* ---------- 8) History & settings ---------- */
    add('history.entries', readHistory().length >= 3, { count: readHistory().length });

    const origAutoClean = settings.autoCleanPlayer;
    const origAutoExcluded = settings.autoCleanExcluded;
    const origBlockedHosts = settings.blockedHosts;
    settings.adblock = false;
    settings.autoCleanPlayer = true;
    settings.autoCleanExcluded = ['example.test'];
    settings.blockedHosts = ['ads.example.test'];
    saveSettings();
    let persisted = false;
    let persistedProtection = {};
    try {
      const saved = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
      persisted = saved.adblock === false;
      persistedProtection = {
        auto: saved.autoCleanPlayer === true,
        excluded: Array.isArray(saved.autoCleanExcluded) && saved.autoCleanExcluded[0] === 'example.test',
        blocked: Array.isArray(saved.blockedHosts) && saved.blockedHosts[0] === 'ads.example.test',
      };
    } catch { /* ignore */ }
    settings.adblock = true;
    settings.autoCleanPlayer = origAutoClean;
    settings.autoCleanExcluded = origAutoExcluded;
    settings.blockedHosts = origBlockedHosts;
    settings.outputDir = originalOut;
    saveSettings();
    add('settings.persist', persisted);
    add('protection.settings-persist', persistedProtection.auto === true
      && persistedProtection.excluded === true && persistedProtection.blocked === true, persistedProtection);

    const originalPrivacy = {
      recordHistory: settings.recordHistory,
      historyRetentionDays: settings.historyRetentionDays,
      hardwareAcceleration: settings.hardwareAcceleration,
    };
    const testPrivacy = {
      recordHistory: !originalPrivacy.recordHistory,
      historyRetentionDays: originalPrivacy.historyRetentionDays === 30 ? 7 : 30,
      hardwareAcceleration: !originalPrivacy.hardwareAcceleration,
    };
    settings.recordHistory = testPrivacy.recordHistory;
    settings.historyRetentionDays = testPrivacy.historyRetentionDays;
    settings.hardwareAcceleration = testPrivacy.hardwareAcceleration;
    saveSettings();
    let savedPrivacy = {};
    try { savedPrivacy = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { /* ignore */ }
    settings.recordHistory = originalPrivacy.recordHistory;
    settings.historyRetentionDays = originalPrivacy.historyRetentionDays;
    settings.hardwareAcceleration = originalPrivacy.hardwareAcceleration;
    saveSettings();
    add('settings.privacy-persist', savedPrivacy.recordHistory === testPrivacy.recordHistory
      && savedPrivacy.historyRetentionDays === testPrivacy.historyRetentionDays
      && savedPrivacy.hardwareAcceleration === testPrivacy.hardwareAcceleration
      && typeof settings.recordHistory === 'boolean', {
      recordHistory: savedPrivacy.recordHistory,
      historyRetentionDays: savedPrivacy.historyRetentionDays,
      hardwareAcceleration: savedPrivacy.hardwareAcceleration,
    });
    const gpuFeature = (() => {
      try { return app.getGPUFeatureStatus(); } catch { return {}; }
    })();
    add('settings.gpu-api', typeof gpuFeature.video_decode === 'string'
      && typeof gpuFeature.gpu_compositing === 'string'
      && typeof settings.hardwareAcceleration === 'boolean', {
      videoDecode: gpuFeature.video_decode,
      compositing: gpuFeature.gpu_compositing,
      accelerationSetting: settings.hardwareAcceleration,
    });

    /* ---------- 9) Browsing history ---------- */
    let browseHistoryServer = null;
    try {
      const http = require('node:http');
      const titleA = `History audit page A ${auditStamp}`;
      const titleB = `History audit page B ${auditStamp}`;
      let historyPort = 0;
      browseHistoryServer = http.createServer((req, res) => {
        const reqUrl = new URL(req.url, 'http://127.0.0.1');
        const title = reqUrl.pathname === '/history-a' ? titleA : (reqUrl.pathname === '/history-b' ? titleB : '');
        if (!title) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1></body></html>`);
      });
      historyPort = await new Promise((resolve) => {
        browseHistoryServer.listen(0, '127.0.0.1', () => resolve(browseHistoryServer.address().port));
      });
      const historyA = `http://127.0.0.1:${historyPort}/history-a`;
      const historyB = `http://127.0.0.1:${historyPort}/history-b`;

      await view(historyA);
      await sleep(1300);
      await view(historyB);
      await sleep(1300);
      let historyList = readBrowseHistory();
      const entryA = historyList.find((entry) => entry.url === historyA);
      const entryB = historyList.find((entry) => entry.url === historyB);
      add('browsing.record', Boolean(entryA && entryB
        && entryA.title === titleA && entryB.title === titleB), {
        foundA: Boolean(entryA),
        foundB: Boolean(entryB),
        titleA: entryA && entryA.title,
        titleB: entryB && entryB.title,
      });

      let historyFileRows = [];
      try { historyFileRows = JSON.parse(fs.readFileSync(browseHistoryFile(), 'utf8')); } catch { /* ignore */ }
      add('browsing.persist', historyFileRows.some((entry) => entry.url === historyA)
        && historyFileRows.some((entry) => entry.url === historyB), {
        file: path.basename(browseHistoryFile()),
        count: historyFileRows.length,
      });

      await view(historyA);
      await sleep(1300);
      historyList = readBrowseHistory();
      add('browsing.dedupe', historyList.filter((entry) => entry.url === historyA).length === 1
        && historyList[0] && historyList[0].url === historyA, {
        count: historyList.filter((entry) => entry.url === historyA).length,
        first: historyList[0] && historyList[0].url,
      });

      await ui("document.getElementById('btn-browse-history').click(); true");
      await sleep(500);
      const historyDialog = await ui(`(() => {
        const modal = document.getElementById('browse-history-modal');
        return {
          open: Boolean(modal && !modal.classList.contains('hidden')),
          rows: [...document.querySelectorAll('#bh-list .bh-row')].map((row) => ({
            title: row.querySelector('.bh-title') ? row.querySelector('.bh-title').textContent : '',
            hasRemove: Boolean(row.querySelector('.bh-remove')),
          })),
          hasPast: !document.getElementById('bh-search').disabled,
        };
      })()`);
      add('browsing.dialog', historyDialog.open && historyDialog.hasPast
        && historyDialog.rows.some((row) => row.title === titleA)
        && historyDialog.rows.some((row) => row.title === titleB)
        && historyDialog.rows.every((row) => row.hasRemove),
      { open: historyDialog.open, rows: historyDialog.rows.length });

      await ui(`(() => {
        const input = document.getElementById('bh-search');
        input.value = ${JSON.stringify(titleA)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await sleep(200);
      const searchOne = await ui(`(() => ({
        rows: [...document.querySelectorAll('#bh-list .bh-row')].map((row) => row.querySelector('.bh-title').textContent),
        empty: Boolean(document.querySelector('#bh-list .bh-empty')),
      }))()`);
      await ui(`(() => {
        const input = document.getElementById('bh-search');
        input.value = ${JSON.stringify(`no-history-${auditStamp}`)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await sleep(200);
      const searchNone = await ui(`(() => ({
        rows: document.querySelectorAll('#bh-list .bh-row').length,
        empty: Boolean(document.querySelector('#bh-list .bh-empty')),
      }))()`);
      add('browsing.search', searchOne.rows.length === 1 && searchOne.rows[0] === titleA
        && !searchOne.empty && searchNone.rows === 0 && searchNone.empty === true, {
        match: searchOne.rows.length,
        noMatch: searchNone.rows,
        emptyShown: searchNone.empty,
      });

      await ui(`(() => {
        const input = document.getElementById('bh-search');
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await sleep(150);
      const openEntry = await ui(`(() => {
        const row = [...document.querySelectorAll('#bh-list .bh-row')]
          .find((node) => node.querySelector('.bh-title') && node.querySelector('.bh-title').textContent === ${JSON.stringify(titleA)});
        if (!row) return false;
        row.querySelector('.bh-open').click();
        return true;
      })()`);
      await sleep(1500);
      const afterOpen = await ui("document.getElementById('view').getURL()");
      const closedAfterOpen = await ui("document.getElementById('browse-history-modal').classList.contains('hidden')");
      add('browsing.open', openEntry && afterOpen === historyA && closedAfterOpen === true, {
        clicked: openEntry,
        url: afterOpen,
        closed: closedAfterOpen,
      });

      mainWindow.focus();
      try { mainWindow.webContents.focus(); } catch { /* ignore */ }
      await sleep(200);
      mainWindow.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'H', modifiers: ['control'] });
      mainWindow.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'H', modifiers: ['control'] });
      await sleep(450);
      const shortcutOpened = await ui("!document.getElementById('browse-history-modal').classList.contains('hidden')");
      add('browsing.shortcut', shortcutOpened === true, { opened: shortcutOpened });
      await ui("document.getElementById('bh-done').click(); true");
      await sleep(200);

      const guest = guestWc();
      if (guest) {
        mainWindow.focus();
        guest.focus();
        await sleep(150);
        guest.sendInputEvent({ type: 'keyDown', keyCode: 'H', modifiers: ['control'] });
        guest.sendInputEvent({ type: 'keyUp', keyCode: 'H', modifiers: ['control'] });
        await sleep(450);
      }
      const pageShortcutOpened = await ui("!document.getElementById('browse-history-modal').classList.contains('hidden')");
      add('browsing.shortcut-page', Boolean(guest) && pageShortcutOpened === true, { opened: pageShortcutOpened });
      await ui("document.getElementById('bh-done').click(); true");
      await sleep(200);

      await ui("document.getElementById('btn-browse-history').click(); true");
      await sleep(500);
      const removeEntry = await ui(`(() => {
        const row = [...document.querySelectorAll('#bh-list .bh-row')]
          .find((node) => node.querySelector('.bh-title') && node.querySelector('.bh-title').textContent === ${JSON.stringify(titleB)});
        if (!row) return false;
        row.querySelector('.bh-remove').click();
        return true;
      })()`);
      await sleep(500);
      const afterRemove = await ui(`window.blobVideo.pageHistory().then((list) => JSON.stringify({
        hasB: list.some((entry) => entry.url === ${JSON.stringify(historyB)}),
        rows: [...document.querySelectorAll('#bh-list .bh-row')].map((row) => row.querySelector('.bh-title').textContent),
      }))`);
      const removeProbe = JSON.parse(afterRemove);
      add('browsing.remove', removeEntry && !removeProbe.hasB
        && !removeProbe.rows.some((title) => title === titleB), { clicked: removeEntry, ...removeProbe });

      const confirmProbe = await ui(`(async () => {
        const original = window.confirm;
        let nativeCalls = 0;
        window.confirm = () => { nativeCalls += 1; return false; };
        try {
          document.getElementById('bh-clear').click();
          await new Promise((resolve) => setTimeout(resolve, 350));
          const modal = document.getElementById('confirm-modal');
          const card = modal.querySelector('.confirm-card');
          const open = !modal.classList.contains('hidden');
          const snapshot = {
            open,
            role: modal.getAttribute('role'),
            titleKey: document.getElementById('confirm-title').getAttribute('data-i18n'),
            message: document.getElementById('confirm-message').textContent,
            acceptKey: document.getElementById('confirm-accept').getAttribute('data-i18n'),
            accept: document.getElementById('confirm-accept').textContent,
            cancel: document.getElementById('confirm-cancel').textContent,
            themed: Boolean(card && getComputedStyle(card).backgroundImage.includes('gradient')),
            historyOpen: !document.getElementById('browse-history-modal').classList.contains('hidden'),
            focused: document.activeElement === document.getElementById('confirm-cancel'),
          };
          document.getElementById('confirm-cancel').click();
          await new Promise((resolve) => setTimeout(resolve, 250));
          const afterCancel = {
            closed: modal.classList.contains('hidden'),
            historyOpen: !document.getElementById('browse-history-modal').classList.contains('hidden'),
            total: (await window.blobVideo.pageHistory()).length,
          };
          document.getElementById('bh-clear').click();
          await new Promise((resolve) => setTimeout(resolve, 350));
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await new Promise((resolve) => setTimeout(resolve, 250));
          const afterEscape = {
            closed: modal.classList.contains('hidden'),
            historyOpen: !document.getElementById('browse-history-modal').classList.contains('hidden'),
          };
          return { nativeCalls, ...snapshot, afterCancel, afterEscape };
        } finally {
          window.confirm = original;
        }
      })()`);
      add('browsing.confirm-dialog', confirmProbe.nativeCalls === 0
        && confirmProbe.open === true && confirmProbe.role === 'alertdialog'
        && confirmProbe.titleKey === 'pageHistory.clearConfirm'
        && Boolean(confirmProbe.message) && confirmProbe.acceptKey === 'pageHistory.clear'
        && Boolean(confirmProbe.accept) && confirmProbe.themed === true
        && confirmProbe.historyOpen === true && confirmProbe.focused === true
        && confirmProbe.afterCancel.closed === true && confirmProbe.afterCancel.historyOpen === true
        && confirmProbe.afterCancel.total > 0
        && confirmProbe.afterEscape.closed === true && confirmProbe.afterEscape.historyOpen === true,
      confirmProbe);

      const clearProbe = await ui(`(async () => {
        document.getElementById('bh-clear').click();
        await new Promise((resolve) => setTimeout(resolve, 350));
        const modalOpen = !document.getElementById('confirm-modal').classList.contains('hidden');
        if (modalOpen) document.getElementById('confirm-accept').click();
        await new Promise((resolve) => setTimeout(resolve, 700));
        const total = await window.blobVideo.pageHistory();
        return {
          modalOpen,
          modalClosed: document.getElementById('confirm-modal').classList.contains('hidden'),
          rows: document.querySelectorAll('#bh-list .bh-row').length,
          empty: Boolean(document.querySelector('#bh-list .bh-empty')),
          total: Array.isArray(total) ? total.length : -1,
        };
      })()`);
      add('browsing.clear', clearProbe.modalOpen === true && clearProbe.modalClosed === true
        && clearProbe.rows === 0 && clearProbe.empty === true
        && clearProbe.total === 0, clearProbe);

      /* ---------- 9b) Browsing history privacy ---------- */
      const privacyBefore = {
        recordHistory: settings.recordHistory,
        historyRetentionDays: settings.historyRetentionDays,
      };
      try {
        const privacyOnUrl = `https://privacy-on-${auditStamp}.example.test/page`;
        const privacyOffUrl = `https://privacy-off-${auditStamp}.example.test/page`;
        await ui("window.blobVideo.setSettings({ recordHistory: true })");
        const wroteOn = addBrowseHistory(privacyOnUrl, 'Privacy audit on');
        const shownOn = readBrowseHistory().some((entry) => entry.url === privacyOnUrl);
        await ui("window.blobVideo.setSettings({ recordHistory: false })");
        const wroteOff = addBrowseHistory(privacyOffUrl, 'Privacy audit off');
        const shownOff = readBrowseHistory().some((entry) => entry.url === privacyOffUrl);
        add('browsing.privacy-record', wroteOn === true && shownOn === true
          && wroteOff === false && shownOff === false, {
          wroteOn,
          shownOn,
          wroteOff,
          shownOff,
          recordHistory: settings.recordHistory,
        });

        const freshUrl = `https://privacy-fresh-${auditStamp}.example.test/page`;
        const oldUrl = `https://privacy-old-${auditStamp}.example.test/page`;
        const now = Date.now();
        writeBrowseHistory([
          { url: freshUrl, title: 'Privacy fresh', visitedAt: now - 2 * 24 * 60 * 60 * 1000 },
          { url: oldUrl, title: 'Privacy old', visitedAt: now - 40 * 24 * 60 * 60 * 1000 },
        ]);
        await ui("window.blobVideo.setSettings({ historyRetentionDays: 30 })");
        const pruned = readBrowseHistory();
        const hasFresh = pruned.some((entry) => entry.url === freshUrl);
        const hasOld = pruned.some((entry) => entry.url === oldUrl);
        const storedSettings = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
        add('browsing.privacy-retention', settings.historyRetentionDays === 30
          && storedSettings.historyRetentionDays === 30 && hasFresh && !hasOld, {
          setting: settings.historyRetentionDays,
          stored: storedSettings.historyRetentionDays,
          hasFresh,
          hasOld,
        });
      } catch (e) {
        add('browsing.privacy-record', false, { error: String((e && e.message) || e).slice(0, 160) });
        add('browsing.privacy-retention', false, { error: String((e && e.message) || e).slice(0, 160) });
      } finally {
        try { await ui("window.blobVideo.setSettings({ recordHistory: true })"); } catch { /* ignore */ }
        try { await ui(`window.blobVideo.setSettings({ recordHistory: ${Boolean(privacyBefore.recordHistory)}, historyRetentionDays: ${Number(privacyBefore.historyRetentionDays) || 0} })`); } catch { /* ignore */ }
        try { writeBrowseHistory([]); } catch { /* ignore */ }
      }
    } catch (e) {
      add('browsing.error', false, { error: String((e && e.message) || e) });
    } finally {
      try { if (browseHistoryServer && browseHistoryServer.closeAllConnections) browseHistoryServer.closeAllConnections(); } catch { /* ignore */ }
      try { if (browseHistoryServer) browseHistoryServer.close(); } catch { /* ignore */ }
    }

    /* ---------- 9c) Continue watching and per-video preferences ---------- */
    const continueStamp = auditStamp;
    const continueKeyA = `audit-continue-a-${continueStamp}`;
    const continueKeyB = `audit-continue-b-${continueStamp}`;
    const continueTitleA = `Continue audit A ${continueStamp}`;
    const continueTitleB = `Continue audit B ${continueStamp}`;
    const continuePageA = `https://continue-a-${continueStamp}.example.test/watch`;
    const continuePageB = `https://continue-b-${continueStamp}.example.test/watch`;
    const continueSrcA = `https://cdn.example.test/continue-a-${continueStamp}.mp4`;
    const continueSrcB = `https://cdn.example.test/continue-b-${continueStamp}.mp4`;
    let continueIdA = '';
    let continueIdB = '';
    try {
      setWatchPosition(continueKeyA, 42, 120, {
        page: continuePageA,
        title: continueTitleA,
        src: continueSrcA,
        ref: continuePageA,
        type: 'file',
      });
      setWatchPosition(continueKeyB, 75, 150, {
        page: continuePageB,
        title: continueTitleB,
        src: continueSrcB,
        ref: continuePageB,
        type: 'hls',
      });
      const continueMainList = listWatchPositions();
      const foundA = continueMainList.find((entry) => entry.key === continueKeyA);
      const foundB = continueMainList.find((entry) => entry.key === continueKeyB);
      continueIdA = foundA ? foundA.id : '';
      continueIdB = foundB ? foundB.id : '';
      const continueApi = JSON.parse(await ui(
        "window.blobVideo.watchList().then((list) => JSON.stringify(list))"
      ));
      const apiA = continueApi.find((entry) => entry.key === continueKeyA);
      const apiB = continueApi.find((entry) => entry.key === continueKeyB);
      add('continue.list', Boolean(foundA && foundB && apiA && apiB
        && apiA.title === continueTitleA && apiA.pageUrl === continuePageA
        && apiA.streamUrl === continueSrcA && apiA.type === 'file'
        && apiA.ref === continuePageA && apiA.time === 42 && apiA.duration === 120
        && Math.abs(apiA.progress - 42 / 120) < 0.01
        && apiB.title === continueTitleB && apiB.type === 'hls'), {
        mainA: Boolean(foundA),
        mainB: Boolean(foundB),
        apiA,
        apiB,
      });

      const listVisible = await ui("document.getElementById('btn-continue') !== null");
      await ui("document.getElementById('btn-continue').click(); true");
      await sleep(700);
      const modalProbe = JSON.parse(await ui(`JSON.stringify((() => {
        const modal = document.getElementById('continue-modal');
        const rows = [...document.querySelectorAll('#continue-list .continue-item')];
        const rowA = rows.find((row) => row.querySelector('.continue-title')
          && row.querySelector('.continue-title').textContent === ${JSON.stringify(continueTitleA)});
        const rowB = rows.find((row) => row.querySelector('.continue-title')
          && row.querySelector('.continue-title').textContent === ${JSON.stringify(continueTitleB)});
        return {
          open: Boolean(modal && !modal.classList.contains('hidden')),
          rowA: Boolean(rowA),
          rowB: Boolean(rowB),
          progressA: rowA && rowA.querySelector('.continue-bar')
            ? rowA.querySelector('.continue-bar').getAttribute('aria-valuenow') : '',
          role: modal ? modal.getAttribute('role') : '',
        };
      })())`));
      add('continue.modal', listVisible === true && Boolean(modalProbe.open && modalProbe.rowA && modalProbe.rowB
        && modalProbe.progressA === '35' && modalProbe.role === 'dialog'), modalProbe);

      const removeClicked = await ui(`(() => {
        const rows = [...document.querySelectorAll('#continue-list .continue-item')];
        const row = rows.find((node) => node.querySelector('.continue-title')
          && node.querySelector('.continue-title').textContent === ${JSON.stringify(continueTitleA)});
        if (!row) return false;
        row.querySelector('.continue-remove').click();
        return true;
      })()`);
      await sleep(600);
      const afterRemove = JSON.parse(await ui(`window.blobVideo.watchList().then((list) => JSON.stringify({
        hasA: list.some((entry) => entry.key === ${JSON.stringify(continueKeyA)}),
        hasB: list.some((entry) => entry.key === ${JSON.stringify(continueKeyB)}),
        titles: [...document.querySelectorAll('#continue-list .continue-title')].map((node) => node.textContent),
      }))`));
      add('continue.remove', removeClicked === true && afterRemove.hasA === false
        && afterRemove.hasB === true
        && !afterRemove.titles.includes(continueTitleA), { removeClicked, ...afterRemove });

      const resumeClicked = await ui(`(() => {
        const rows = [...document.querySelectorAll('#continue-list .continue-item')];
        const row = rows.find((node) => node.querySelector('.continue-title')
          && node.querySelector('.continue-title').textContent === ${JSON.stringify(continueTitleB)});
        if (!row) return false;
        row.querySelector('.continue-go').click();
        return true;
      })()`);
      await sleep(900);
      const openedUrl = await ui("document.getElementById('view').getURL()");
      let openedParams = null;
      try { openedParams = new URL(openedUrl).searchParams; } catch { /* ignore */ }
      add('continue.open', resumeClicked === true
        && String(openedUrl).includes('player.html')
        && openedParams && openedParams.get('key') === continueKeyB
        && openedParams.get('resume') === '1'
        && openedParams.get('page') === continuePageB
        && openedParams.get('src') === continueSrcB
        && openedParams.get('title') === continueTitleB, { resumeClicked, url: openedUrl });

      /* Protocol round-trip: the clean player stores audio/subtitle choices by key */
      const prefsKey = `audit-prefs-${continueStamp}`;
      let prefsRound = {};
      try {
        prefsRound = JSON.parse(await guestWc().executeJavaScript(`(async () => {
          const post = await fetch('bvmedia://prefs/?t=' + ${JSON.stringify(MEDIA_TOKEN)}, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              key: ${JSON.stringify(prefsKey)},
              audio: { language: 'ar', label: 'Arabic', roles: ['main'] },
              subtitle: { mode: 'off' },
            }),
          });
          const metaQuery = new URLSearchParams({
            t: ${JSON.stringify(MEDIA_TOKEN)},
            key: ${JSON.stringify(prefsKey)},
          });
          const meta = await (await fetch('bvmedia://meta/?' + metaQuery.toString())).json();
          return JSON.stringify({ status: post.status, prefs: meta.preferences });
        })()`));
      } catch (e) {
        prefsRound = { error: String((e && e.message) || e).slice(0, 160) };
      } finally {
        try { setPlayerPrefs(prefsKey, { audio: null, subtitle: null }); } catch { /* ignore */ }
      }
      add('prefs.roundtrip', prefsRound.status === 200
        && Boolean(prefsRound.prefs && prefsRound.prefs.audio && prefsRound.prefs.subtitle)
        && prefsRound.prefs.audio.language === 'ar'
        && Array.isArray(prefsRound.prefs.audio.roles)
        && prefsRound.prefs.audio.roles[0] === 'main'
        && prefsRound.prefs.subtitle.mode === 'off', prefsRound);
    } catch (e) {
      for (const name of ['continue.list', 'continue.modal', 'continue.remove', 'continue.open', 'prefs.roundtrip']) {
        if (!results.some((result) => result.name === name)) add(name, false, { error: String((e && e.message) || e).slice(0, 160) });
      }
    } finally {
      try { if (continueIdA) removeWatchPositionById(continueIdA); } catch { /* ignore */ }
      try { if (continueIdB) removeWatchPositionById(continueIdB); } catch { /* ignore */ }
    }

    /* ---------- 10) Anti-adblock bypass and newest-link UI ---------- */
    let bypassServer = null;
    try {
      const http = require('node:http');
      const antiPage = fs.readFileSync(path.join(APP_ROOT, 'test', 'anti-adblock.html'), 'utf8');
      let bypassPort = 0;
      bypassServer = http.createServer((req, res) => {
        if (req.url === '/anti-adblock') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(antiPage);
          return;
        }
        res.writeHead(404);
        res.end();
      });
      bypassPort = await new Promise((resolve) => {
        bypassServer.listen(0, '127.0.0.1', () => resolve(bypassServer.address().port));
      });
      const bypassUrl = `http://127.0.0.1:${bypassPort}/anti-adblock`;
      await ui(`(() => {
        for (const id of ['browse-history-modal', 'settings-modal', 'bookmarks-modal', 'history-modal', 'guide-modal', 'confirm-modal']) {
          const el = document.getElementById(id);
          if (el) el.classList.add('hidden');
        }
        document.querySelectorAll('.toast').forEach((el) => el.remove());
        return true;
      })()`);
      const adblockBefore = settings.adblock;
      settings.adblock = true;
      adblockState.enabled = true;
      saveSettings();
      pushAdblockStats();
      await view(bypassUrl);

      let bypassProbe = {};
      for (let i = 0; i < 25; i += 1) {
        await sleep(300);
        try {
          bypassProbe = JSON.parse(await guestWc().executeJavaScript(`JSON.stringify({
            state: window.__auditAdState || '',
            overlayAdded: window.__auditOverlayAdded === true,
            overlayPresent: !!document.querySelector('.adblock-cover'),
            bodyOverflow: getComputedStyle(document.body).overflow,
            guard: window.__daveAntiAdblockGuard === true,
            heading: !!document.querySelector('h1'),
          })`));
        } catch { continue; }
        if (bypassProbe.state === 'error' && bypassProbe.overlayAdded === true && bypassProbe.overlayPresent === false) break;
      }
      add('adblock.bypass', bypassProbe.state === 'error' && bypassProbe.overlayAdded === true
        && bypassProbe.overlayPresent === false && bypassProbe.guard === true && bypassProbe.heading === true,
      bypassProbe);
      add('adblock.bypass-scroll', bypassProbe.bodyOverflow !== 'hidden', { bodyOverflow: bypassProbe.bodyOverflow });
      const noAllowProbe = JSON.parse(await ui(`JSON.stringify({
        actionable: document.querySelectorAll('.toast.actionable').length,
        allowBox: !!document.getElementById('adblock-allowed'),
      })`));
      add('adblock.bypass-no-allow', noAllowProbe.actionable === 0 && noAllowProbe.allowBox === false
        && !Object.prototype.hasOwnProperty.call(LOCALES.en, 'adblock.allowHere')
        && !Object.prototype.hasOwnProperty.call(LOCALES.ar, 'adblock.allowHere'), noAllowProbe);

      const pageInfo = JSON.parse(await ui(`JSON.stringify({
        url: document.getElementById('view').getURL(),
        title: document.getElementById('view').getTitle(),
      })`));
      const now = Date.now();
      const makeStream = (id, name, at) => ({
        id,
        url: `https://cdn.audit.test/${name}/master.m3u8`,
        kind: 'hls',
        contentType: 'application/vnd.apple.mpegurl',
        size: 0,
        host: 'cdn.audit.test',
        hostLabel: '',
        frameUrl: pageInfo.url,
        pageUrl: pageInfo.url,
        pageTitle: pageInfo.title,
        at,
        variants: 0,
        parentId: null,
        hidden: false,
      });
      mainWindow.webContents.send('stream:found', makeStream('audit-link-old', 'old', now - 5000));
      await sleep(250);
      mainWindow.webContents.send('stream:found', makeStream('audit-link-new', 'new', now));
      await sleep(350);
      const latestProbe = await ui(`(() => {
        const group = document.querySelector('#stream-list .group.current');
        if (!group) return { error: 'no current group' };
        const cards = [...group.querySelectorAll('.card')];
        const more = group.querySelector('.group-more');
        return {
          cards: cards.map((card) => ({
            id: card.dataset.id,
            older: card.classList.contains('older'),
            display: getComputedStyle(card).display,
            latestBadge: Boolean(card.querySelector('.card-latest') && !card.querySelector('.card-latest').classList.contains('hidden')),
          })),
          moreHidden: Boolean(more && more.classList.contains('hidden')),
          moreLabel: more ? more.textContent : '',
        };
      })()`);
      const latestNew = (latestProbe.cards || []).find((card) => card.id === 'audit-link-new');
      const latestOld = (latestProbe.cards || []).find((card) => card.id === 'audit-link-old');
      add('sidebar.latest', (latestProbe.cards || []).length === 2
        && Boolean(latestNew && latestNew.display !== 'none' && latestNew.latestBadge === true)
        && Boolean(latestOld && latestOld.display === 'none')
        && latestProbe.moreHidden === false && Boolean(latestProbe.moreLabel), latestProbe);

      const earlierProbe = await ui(`(() => {
        const group = document.querySelector('#stream-list .group.current');
        if (!group) return { error: 'no current group' };
        const more = group.querySelector('.group-more');
        const older = [...group.querySelectorAll('.card')].find((card) => card.dataset.id === 'audit-link-old');
        const before = older ? getComputedStyle(older).display : '';
        more.click();
        const after = older ? getComputedStyle(older).display : '';
        const expanded = more.getAttribute('aria-expanded');
        const groupExpanded = group.classList.contains('show-older');
        more.click();
        return {
          before,
          after,
          expanded,
          groupExpanded,
          collapsedAgain: !group.classList.contains('show-older'),
        };
      })()`);
      add('sidebar.earlier', earlierProbe.before === 'none' && earlierProbe.after !== 'none'
        && earlierProbe.expanded === 'true' && earlierProbe.groupExpanded === true
        && earlierProbe.collapsedAgain === true, earlierProbe);

      await ui(`(() => {
        const group = document.querySelector('#stream-list .group.current');
        const clear = group && group.querySelector('.group-clear');
        if (clear) clear.click();
        document.querySelectorAll('.toast').forEach((el) => el.remove());
        return true;
      })()`);
      settings.adblock = adblockBefore;
      adblockState.enabled = adblockBefore !== false;
      saveSettings();
      pushAdblockStats();
    } catch (e) {
      add('adblock.bypass-error', false, { error: String((e && e.message) || e) });
    } finally {
      try { if (bypassServer && bypassServer.closeAllConnections) bypassServer.closeAllConnections(); } catch { /* ignore */ }
      try { if (bypassServer) bypassServer.close(); } catch { /* ignore */ }
    }

    /* ---------- 11) Tabs and session restore state ---------- */
    let tabServer = null;
    const tabCheckNames = ['tabs.multi', 'tabs.switch', 'tabs.session', 'tabs.session-sanitize', 'tabs.close', 'tabs.open-command'];
    try {
      const http = require('node:http');
      const tabTitleA = `Tab audit A ${auditStamp}`;
      const tabTitleB = `Tab audit B ${auditStamp}`;
      tabServer = http.createServer((req, res) => {
        const reqUrl = new URL(req.url, 'http://127.0.0.1');
        const title = reqUrl.pathname === '/tab-a' ? tabTitleA : (reqUrl.pathname === '/tab-b' ? tabTitleB : '');
        if (!title) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1></body></html>`);
      });
      const tabPort = await new Promise((resolve) => {
        tabServer.listen(0, '127.0.0.1', () => resolve(tabServer.address().port));
      });
      const tabUrlA = `http://127.0.0.1:${tabPort}/tab-a`;
      const tabUrlB = `http://127.0.0.1:${tabPort}/tab-b`;

      await ui(`(() => {
        for (const id of ['settings-modal', 'browse-history-modal', 'bookmarks-modal', 'history-modal', 'guide-modal', 'confirm-modal', 'continue-modal']) {
          const modal = document.getElementById(id);
          if (modal) modal.classList.add('hidden');
        }
        document.querySelectorAll('.toast').forEach((node) => node.remove());
        return true;
      })()`);

      const tabSnapshot = async () => JSON.parse(await ui(`JSON.stringify({
        count: document.querySelectorAll('#tab-list .tab').length,
        labels: [...document.querySelectorAll('#tab-list .tab-title')].map((el) => el.textContent),
        active: [...document.querySelectorAll('#tab-list .tab')].findIndex((el) => el.classList.contains('active')),
        url: document.getElementById('view') ? document.getElementById('view').getURL() : '',
        address: document.getElementById('address') ? document.getElementById('address').value : '',
        title: document.title,
      })`));
      const closeExtraTabs = async () => {
        for (let i = 0; i < 6; i += 1) {
          const current = await tabSnapshot();
          if (current.count <= 1) return;
          await ui(`(() => {
            const list = [...document.querySelectorAll('#tab-list .tab')];
            const last = list[list.length - 1];
            const close = last && last.querySelector('.tab-close');
            if (close) close.click();
            return true;
          })()`);
          await sleep(500);
        }
      };

      await closeExtraTabs();
      await view(tabUrlA);
      await sleep(700);
      const beforeNew = await tabSnapshot();
      await ui("document.getElementById('tab-new').click(); true");
      await sleep(650);
      await view(tabUrlB);
      await sleep(700);
      const afterNew = await tabSnapshot();
      add('tabs.multi', beforeNew.count === 1 && afterNew.count === 2
        && afterNew.active === 1 && afterNew.labels.includes(tabTitleA)
        && afterNew.labels[1] === tabTitleB && afterNew.url === tabUrlB
        && afterNew.address === tabUrlB, { beforeNew, afterNew });

      await ui("document.querySelectorAll('#tab-list .tab')[0].click(); true");
      await sleep(500);
      const activeA = await tabSnapshot();
      await ui("document.querySelectorAll('#tab-list .tab')[1].click(); true");
      await sleep(500);
      const activeB = await tabSnapshot();
      add('tabs.switch', activeA.active === 0 && activeA.url === tabUrlA
        && activeA.address === tabUrlA && activeB.active === 1
        && activeB.url === tabUrlB && activeB.address === tabUrlB
        && String(activeB.title).includes(tabTitleB), { activeA, activeB });

      let savedTabs = readSessionTabs();
      for (let i = 0; i < 25; i += 1) {
        savedTabs = readSessionTabs();
        if (savedTabs.tabs.length === 2 && savedTabs.tabs[0].url === tabUrlA
          && savedTabs.tabs[1].url === tabUrlB && savedTabs.tabs[0].title === tabTitleA
          && savedTabs.tabs[1].title === tabTitleB && savedTabs.active === 1) break;
        await sleep(150);
      }
      add('tabs.session', savedTabs.tabs.length === 2
        && savedTabs.tabs[0].url === tabUrlA && savedTabs.tabs[1].url === tabUrlB
        && savedTabs.tabs[0].title === tabTitleA && savedTabs.tabs[1].title === tabTitleB
        && savedTabs.active === 1, savedTabs);

      const sanitized = sanitizeSession({
        tabs: [
          { url: 'javascript:alert(1)', title: 'bad' },
          { url: 'https://example.test/ok', title: '  Tab   title  ' },
          { url: 'dave:start', title: 'ignored' },
          'not a url',
          { url: 'file:///etc/passwd', title: 'local' },
        ],
        active: 99,
      });
      add('tabs.session-sanitize', sanitized.tabs.length === 2
        && sanitized.tabs[0].url === 'https://example.test/ok'
        && sanitized.tabs[0].title === 'Tab title'
        && sanitized.tabs[1].url === 'dave:start' && sanitized.tabs[1].title === ''
        && sanitized.active === 1, sanitized);

      await ui("document.querySelector('.tab.active .tab-close').click(); true");
      await sleep(700);
      const afterClose = await tabSnapshot();
      let savedAfterClose = readSessionTabs();
      for (let i = 0; i < 25; i += 1) {
        savedAfterClose = readSessionTabs();
        if (savedAfterClose.tabs.length === 1 && savedAfterClose.tabs[0].url === tabUrlA
          && savedAfterClose.active === 0) break;
        await sleep(150);
      }
      add('tabs.close', afterClose.count === 1 && afterClose.url === tabUrlA
        && afterClose.labels.length === 1 && afterClose.labels[0] === tabTitleA
        && savedAfterClose.tabs.length === 1
        && savedAfterClose.tabs[0].url === tabUrlA && savedAfterClose.active === 0,
      { afterClose, saved: savedAfterClose });

      mainWindow.webContents.send('tabs:command', { action: 'open', url: tabUrlB });
      let openedCommand = {};
      for (let i = 0; i < 25; i += 1) {
        await sleep(150);
        openedCommand = await tabSnapshot();
        if (openedCommand.count === 2 && openedCommand.active === 1
          && openedCommand.url === tabUrlB && openedCommand.labels[1] === tabTitleB) break;
      }
      add('tabs.open-command', openedCommand.count === 2 && openedCommand.active === 1
        && openedCommand.url === tabUrlB && openedCommand.address === tabUrlB
        && openedCommand.labels[1] === tabTitleB, openedCommand);
    } catch (e) {
      const detail = { error: String((e && e.message) || e).slice(0, 200) };
      for (const name of tabCheckNames) {
        if (!results.some((result) => result.name === name)) add(name, false, detail);
      }
    } finally {
      try {
        for (let i = 0; i < 6; i += 1) {
          const count = Number(await ui("document.querySelectorAll('#tab-list .tab').length"));
          if (count <= 1) break;
          await ui(`(() => {
            const list = [...document.querySelectorAll('#tab-list .tab')];
            const last = list[list.length - 1];
            const close = last && last.querySelector('.tab-close');
            if (close) close.click();
            return true;
          })()`);
          await sleep(500);
        }
      } catch { /* ignore cleanup errors */ }
      try { if (tabServer && tabServer.closeAllConnections) tabServer.closeAllConnections(); } catch { /* ignore */ }
      try { if (tabServer) tabServer.close(); } catch { /* ignore */ }
    }

  } catch (e) {
    add('audit.crash', false, { error: String((e && e.stack) || e) });
  } finally {
    try { fs.rmSync(auditDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try {
      await view('file://' + path.join(UI_DIR, 'start.html'));
      await sleep(900);
    } catch { /* ignore */ }
    try {
      writeBrowseHistory(savedBrowseHistory.map((entry) => ({ ...entry })));
    } catch { /* ignore */ }
    try {
      writeSessionTabs(savedSessionTabs);
    } catch { /* ignore */ }
  }

  const failed = results.filter((r) => !r.ok);
  console.log('AUDIT_RESULT:' + JSON.stringify({ ok: failed.length === 0, total: results.length, failed: failed.map((f) => f.name), results }));
  app.exit(failed.length ? 1 : 0);
}

async function runInfo() {
  console.log('INFO_RESULT:' + JSON.stringify({
    version: app.getVersion(),
    packaged: app.isPackaged,
    ytdlp: YTDLP,
    ytdlpBundled: fileExists(path.join(BIN_DIR, 'yt-dlp')),
    ffmpeg: FFMPEG_DIR ? path.join(FFMPEG_DIR, 'ffmpeg') : 'ffmpeg (system)',
    filters: fileExists(path.join(FILTERS_DIR, 'easylist.txt')),
    adblocker: (() => { try { require.resolve('@ghostery/adblocker'); return true; } catch { return false; } })(),
    outputDir: settings.outputDir,
    gpu: (() => {
      try {
        const status = app.getGPUFeatureStatus();
        return { videoDecode: status.video_decode, compositing: status.gpu_compositing };
      } catch { return null; }
    })(),
  }));
  app.exit(0);
}

async function runSmoke() {
  attachSniffer();
  createWindow();
  await new Promise((r) => setTimeout(r, 6000));
  let ok = false;
  try {
    ok = await mainWindow.webContents.executeJavaScript(
      'Boolean(document.querySelector("webview") && document.querySelector("#stream-list"))'
    );
  } catch { /* ignore */ }
  let tabState = {};
  try {
    tabState = await mainWindow.webContents.executeJavaScript(`(() => {
      const tabEls = [...document.querySelectorAll('#tab-list .tab')];
      const selected = tabEls.find((el) => el.getAttribute('aria-selected') === 'true');
      const active = document.getElementById('view');
      return {
        tabCount: tabEls.length,
        labels: tabEls.map((el) => {
          const label = el.querySelector('.tab-title');
          return label ? label.textContent : '';
        }),
        activeLabel: selected && selected.querySelector('.tab-title')
          ? selected.querySelector('.tab-title').textContent : '',
        activeUrl: active && typeof active.getURL === 'function' ? active.getURL() : '',
        activeTitle: document.title,
      };
    })()`);
  } catch (e) { tabState = { error: String((e && e.message) || e).slice(0, 160) }; }
  const gpu = (() => {
    try { return app.getGPUFeatureStatus(); } catch { return {}; }
  })();
  console.log('SMOKE_RESULT:' + JSON.stringify({
    ok,
    gpuVideoDecode: gpu.video_decode,
    gpuCompositing: gpu.gpu_compositing,
    hardwareAcceleration: settings.hardwareAcceleration,
    tabs: tabState,
  }));
  app.exit(ok ? 0 : 1);
}

/* ============================== Lifecycle ============================== */

const singleLock = app.requestSingleInstanceLock();
if (!singleLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  // Widevine component updates must not bypass Tor. Protected playback still
  // uses the CDM bundled with DAVE.
  if (startupTorEnabled()) app.commandLine.appendSwitch('disable-component-update');
  if (!startupHardwareAcceleration()) app.disableHardwareAcceleration();

  app.whenReady().then(async () => {
    try { app.setDesktopName('dave.desktop'); } catch { /* ignore */ }
    migrateOldData();
    loadSettings();
    syncTorComponents();
    if (!settings.torEnabled) await prepareWidevine();
    installWidevine();
    loadDownloadJobs();
    registerIpc();
    Menu.setApplicationMenu(null);
    app.setAboutPanelOptions({ applicationName: 'DAVE', applicationVersion: app.getVersion(), copyright: 'Copyright (C) 2026 DAVE contributors — bghub@balnaimi.com' });

    const args = process.argv.slice(1);
    if (args.includes('--selftest')) return runSelfTest();
    if (args.includes('--audio-group-test')) return runAudioGroupTest();
    if (args.includes('--fullscreen-policy-test')) return runFullscreenPolicyTest();
    if (args.includes('--record-stop-test')) return runRecordStopTest();
    if (args.includes('--tor-test')) return runTorTest();
    if (args.includes('--smoke')) return runSmoke();
    if (args.includes('--ui-test')) return runUiTest();
    if (args.includes('--proxy-debug')) return runProxyDebug();
    if (args.includes('--audit')) return runAudit();
    if (args.includes('--info')) return runInfo();
    if (args.includes('--persist-test')) return runPersistTest();
    if (args.includes('--player-test')) return runPlayerTest();
    if (args.includes('--adblock-test')) return runAdblockTest();
    const dlArg = args.find((a) => a.startsWith('--download-test='));
    if (dlArg) return runDownloadTest(dlArg.slice('--download-test='.length));
    const shotArg = args.find((a) => a.startsWith('--screenshot='));
    if (shotArg) return runScreenshot(shotArg.split('=')[1]);

    attachSniffer();
    if (settings.torEnabled) {
      try { await enqueueTor(() => startTorEngine()); } catch { /* error state is reported in the window */ }
    }
    createWindow();
    maybeStartStartupUpdateCheck();

    app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
  });

  app.on('window-all-closed', () => {
    for (const job of downloads.values()) {
      if (job.cancelled) {
        try { if (job.proc) job.proc.kill('SIGINT'); } catch { /* ignore */ }
        removeJobDir(job);
        reservedNames.delete(job.displayName);
        downloads.delete(job.id);
        continue;
      }
      if (job.retryTimer) {
        clearTimeout(job.retryTimer);
        job.retryTimer = null;
      }
      if (job.proc) {
        job.pauseRequested = true;
        try { job.proc.kill('SIGINT'); } catch { /* ignore */ }
        job.status = 'paused';
        job.updatedAt = Date.now();
      } else if (job.launching) {
        job.pauseRequested = true;
        job.status = 'paused';
        job.updatedAt = Date.now();
      } else if (['starting', 'downloading', 'merging', 'resuming', 'retrying', 'pausing'].includes(job.status)) {
        job.status = 'paused';
        job.updatedAt = Date.now();
      }
    }
    writeDownloadJobsNow();
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('will-quit', () => {
    const proc = torProc;
    torProc = null;
    if (torBootTimer) {
      clearTimeout(torBootTimer);
      torBootTimer = null;
    }
    if (proc) {
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    }
  });

  app.on('web-contents-created', (_e, contents) => {
    attachEditing(contents);
    try { contents.setWebRTCIPHandlingPolicy(torWebRtcPolicy()); } catch { /* ignore */ }
    if (contents.getType() === 'webview') return; // guests have a dedicated handler in did-attach-webview
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
  });
}
