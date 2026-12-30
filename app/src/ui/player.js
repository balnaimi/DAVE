'use strict';

/* ============================================================
   Clean player: plays a stream URL directly through the app proxy
   — no site page, no site scripts, no overlays, no ads.
   ============================================================ */
const t = (key, vars) => (window.daveI18n ? window.daveI18n.t(key, vars) : key);

const params = new URLSearchParams(location.search || '');
const SRC = params.get('src') || '';
const TYPE = params.get('type') || 'file';
const PAGE = params.get('page') || '';
const REF = params.get('ref') || '';
const TOKEN = params.get('t') || '';
const TITLE = params.get('title') || '';
const RESUME = params.get('resume') === '1';
const normalizePage = (value) => {
  try {
    const u = new URL(value);
    u.hash = '';
    return u.href;
  } catch { return String(value || ''); }
};
const WATCH_KEY = params.get('key')
  || `${normalizePage(PAGE || REF || location.href)}\n${TITLE.trim() || String(SRC).split('#')[0].split('?')[0]}`;

const video = document.getElementById('video');
const bar = document.getElementById('bar');
const hint = document.getElementById('hint');
const msg = document.getElementById('msg');
const loading = document.getElementById('loading');
const loadingNote = document.getElementById('loading-note');
const msgTitle = document.getElementById('msg-title');
const msgBody = document.getElementById('msg-body');
const titleEl = document.getElementById('title');
const resumeEl = document.getElementById('resume');
const resumeNote = document.getElementById('resume-note');
const subsBtn = document.getElementById('subs-btn');
const subsMenu = document.getElementById('subs-menu');
const subsList = document.getElementById('subs-list');
const subsLoad = document.getElementById('subs-load');
const subsFile = document.getElementById('subs-file');
const subsNote = document.getElementById('subs-note');
const playbackBtn = document.getElementById('playback-btn');
const playbackMenu = document.getElementById('playback-menu');
const playbackList = document.getElementById('playback-list');
const pipBtn = document.getElementById('pip-btn');

const DIRECT = params.get('direct') === '1';
const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

let shakaPlayer = null;
let shakaProxyRegistered = false;
let shakaFailed = false;

const proxied = (url) => (DIRECT ? url : `bvmedia://media/?u=${encodeURIComponent(url)}`
  + `&r=${encodeURIComponent(REF)}&t=${encodeURIComponent(TOKEN)}`);
const proxiedSubtitle = (url) => `bvmedia://media/?u=${encodeURIComponent(url)}`
  + `&r=${encodeURIComponent(PAGE || REF)}&t=${encodeURIComponent(TOKEN)}`;

let metaLoaded = false;
let metaRequested = false;
let mediaReady = false;
let playbackStarted = false;
let resumeOpen = false;
let savedPosition = null;
let siteSubtitles = [];
let siteSubsFetchedAt = 0;
let subtitleBusyUrl = '';
let subtitleNoticeKey = '';
let subtitleOpen = false;
let playbackOpen = false;
let playbackRate = 1;
let playbackRateTouched = false;
let positionMetaSent = false;
let savedPrefs = null;
let savedPrefsLoaded = false;
let shakaReady = false;
let audioPrefApplied = false;
let subtitlePrefApplied = false;
let subtitlePrefRetries = 0;
let subtitlePrefTimer = null;
let hideTimer = null;
const loadedSubtitleUrls = new Set();
const subtitleMetaByTrack = new WeakMap();
const generatedSubtitleTracks = new WeakSet();

function report(kind, info) {
  try {
    const line = `${kind} ${JSON.stringify(info)}`;
    fetch(`bvmedia://log/?e=${encodeURIComponent(line.slice(0, 700))}&t=${encodeURIComponent(TOKEN)}`).catch(() => {});
  } catch { /* ignore */ }
}

function showMessage(title, body, detail) {
  msgTitle.textContent = title;
  msgBody.textContent = body;
  const detailText = detail || SRC;
  const details = document.getElementById('msg-details');
  document.getElementById('msg-url').textContent = detailText;
  if (details) {
    details.open = false;
    details.classList.toggle('hidden', !detailText);
  }
  loading.classList.remove('show');
  msg.classList.add('show');
  bar.classList.remove('hidden');
}

let refreshBusy = false;

async function requestFreshLink() {
  if (refreshBusy) return;
  if (!TOKEN || !/^https?:\/\//i.test(PAGE)) {
    location.reload();
    return;
  }
  refreshBusy = true;
  const button = document.getElementById('msg-retry');
  const label = button.textContent;
  button.disabled = true;
  button.textContent = t('player.refreshing');
  msgBody.textContent = t('player.refreshHint');
  try { savePosition(); } catch { /* ignore */ }
  const q = new URLSearchParams();
  q.set('t', TOKEN);
  q.set('key', WATCH_KEY);
  q.set('page', PAGE);
  q.set('title', TITLE);
  q.set('src', SRC);
  q.set('ref', REF);
  q.set('type', TYPE);
  q.set('position', String(Number(video.currentTime) || 0));
  try {
    const res = await fetch(`bvmedia://refresh/?${q.toString()}`);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    // The browser navigates to the source page and reopens this player with
    // a fresh link; no further work is needed on this page.
  } catch {
    refreshBusy = false;
    button.disabled = false;
    button.textContent = label;
    msgBody.textContent = t('player.refreshFailed');
  }
}

document.getElementById('msg-retry').addEventListener('click', () => { requestFreshLink(); });
document.getElementById('msg-back').addEventListener('click', () => history.back());
document.getElementById('msg-copy').addEventListener('click', async () => {
  const button = document.getElementById('msg-copy');
  button.textContent = t('player.copy');
  try {
    await navigator.clipboard.writeText(SRC);
    button.textContent = t('player.copied');
    setTimeout(() => { button.textContent = t('player.copy'); }, 1800);
  } catch { /* clipboard unavailable */ }
});

function hideLoading() {
  loading.classList.remove('show');
}

function showLoading(note) {
  loading.classList.add('show');
  msg.classList.remove('show');
  if (note) loadingNote.textContent = note;
}

function fmtTime(value) {
  let total = Math.max(0, Math.floor(Number(value) || 0));
  const h = Math.floor(total / 3600);
  total %= 3600;
  const m = Math.floor(total / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

/* ------------------------------ Programmatic info ------------------------------ */

function watchMetaUrl() {
  const q = new URLSearchParams();
  q.set('t', TOKEN);
  if (PAGE) q.set('page', PAGE);
  if (WATCH_KEY) q.set('key', WATCH_KEY);
  return `bvmedia://meta/?${q.toString()}`;
}

async function fetchMetaData(timeoutMs = 4000) {
  if (!TOKEN) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(watchMetaUrl(), { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; } finally { clearTimeout(timer); }
}

function normalizeSiteSubtitles(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || !/^https?:\/\//i.test(String(item.url || ''))) continue;
    const url = String(item.url);
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({
      label: String(item.label || '').slice(0, 100),
      lang: String(item.lang || '').slice(0, 20),
      url,
      automatic: Boolean(item.automatic),
    });
    if (out.length >= 20) break;
  }
  return out;
}

function applyMeta(data, updatePosition) {
  if (!data) return;
  if (updatePosition && data.position) savedPosition = data.position;
  if (updatePosition && !playbackRateTouched && data.playbackRate !== undefined) {
    const rate = Number(data.playbackRate);
    if (PLAYBACK_RATES.includes(rate)) {
      playbackRate = rate;
      applyPlaybackRate();
      if (playbackOpen) renderPlaybackMenu();
    }
  }
  if (Array.isArray(data.subtitles)) siteSubtitles = normalizeSiteSubtitles(data.subtitles);
  savedPrefs = data.preferences && typeof data.preferences === 'object' ? data.preferences : null;
  savedPrefsLoaded = true;
  siteSubsFetchedAt = Date.now();
  applySavedPreferences();
}

function savePlayerPrefs(patch) {
  if (!TOKEN || !WATCH_KEY || !patch || typeof patch !== 'object') return;
  if (!savedPrefs) savedPrefs = {};
  if (Object.prototype.hasOwnProperty.call(patch, 'audio')) savedPrefs.audio = patch.audio;
  if (Object.prototype.hasOwnProperty.call(patch, 'subtitle')) savedPrefs.subtitle = patch.subtitle;
  const q = new URLSearchParams();
  q.set('t', TOKEN);
  fetch(`bvmedia://prefs/?${q.toString()}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: WATCH_KEY, ...patch }),
    keepalive: true,
  }).catch(() => {});
}

function audioPrefForTrack(track) {
  return {
    language: String(track.language || ''),
    label: String(track.label || ''),
    roles: Array.isArray(track.roles) ? track.roles.slice(0, 6) : [],
    channelsCount: Number(track.channelsCount) || 0,
  };
}

function audioPrefMatches(track, pref) {
  if (!track || !pref) return false;
  if (pref.language && String(track.language || '').toLowerCase() !== String(pref.language).toLowerCase()) return false;
  if (pref.label && String(track.label || '').toLowerCase() !== String(pref.label).toLowerCase()) return false;
  if (pref.channelsCount && Number(track.channelsCount) !== Number(pref.channelsCount)) return false;
  const roles = Array.isArray(pref.roles) ? pref.roles : [];
  if (roles.length) {
    const trackRoles = Array.isArray(track.roles) ? track.roles : [];
    if (!roles.every((role) => trackRoles.includes(role))) return false;
  }
  return true;
}

function applySavedAudioPref() {
  if (!savedPrefsLoaded || audioPrefApplied || !shakaReady || !shakaPlayer) return;
  audioPrefApplied = true;
  const pref = savedPrefs && savedPrefs.audio;
  if (!pref) return;
  try {
    const tracks = shakaPlayer.getAudioTracks() || [];
    let match = tracks.find((track) => audioPrefMatches(track, pref));
    if (!match && pref.language) {
      match = tracks.find((track) => String(track.language || '').toLowerCase()
        === String(pref.language).toLowerCase());
    }
    if (!match) return;
    if (!match.active) shakaPlayer.selectAudioTrack(match);
    applyPlaybackRate();
    if (playbackOpen) renderPlaybackMenu();
  } catch { /* ignore */ }
}

function subtitlePrefForTrack(track) {
  return {
    mode: 'on',
    label: String(track.label || ''),
    language: String(track.language || ''),
    kind: String(track.kind || ''),
    url: '',
  };
}

function subtitlePrefMatchesTrack(track, pref) {
  if (!track || !pref) return false;
  if (pref.label && String(track.label || '') !== String(pref.label)) return false;
  if (pref.language && String(track.language || '') !== String(pref.language)) return false;
  if (pref.kind && String(track.kind || '') !== String(pref.kind)) return false;
  return true;
}

function applySavedSubtitlePref() {
  if (!savedPrefsLoaded || subtitlePrefApplied) return;
  const pref = savedPrefs && savedPrefs.subtitle;
  if (!pref) {
    subtitlePrefApplied = true;
    return;
  }
  if (pref.mode === 'off') {
    // Tracks can arrive after the metadata. Keep enforcing "off" whenever the
    // player adds or auto-selects a track instead of locking the preference.
    turnOffSubtitles({ persist: false });
    return;
  }
  if (pref.mode !== 'on') {
    subtitlePrefApplied = true;
    return;
  }
  if (pref.url) {
    let site = siteSubtitles.find((item) => item.url === pref.url);
    if (!site) {
      try {
        const wanted = new URL(pref.url);
        site = siteSubtitles.find((item) => {
          try {
            const candidate = new URL(item.url);
            return candidate.origin === wanted.origin && candidate.pathname === wanted.pathname;
          } catch { return false; }
        });
      } catch { /* ignore malformed saved URL */ }
    }
    if (!site && pref.language) {
      const matches = siteSubtitles.filter((item) => item.lang === pref.language);
      if (matches.length === 1) site = matches[0];
    }
    if (site) {
      subtitlePrefApplied = true;
      clearTimeout(subtitlePrefTimer);
      subtitlePrefTimer = null;
      if (!loadedSubtitleUrls.has(site.url)) {
        loadSiteSubtitle(site, { restore: true }).catch(() => {});
      }
      return;
    }
    if (!metaLoaded) return;
  }
  const match = captionTracks().find((track) => subtitlePrefMatchesTrack(track, pref));
  if (match) {
    subtitlePrefApplied = true;
    clearTimeout(subtitlePrefTimer);
    subtitlePrefTimer = null;
    selectCaptionTrack(match, { persist: false });
    return;
  }
  if (!pref.url && !shakaReady && !mediaReady) return;
  if (subtitlePrefTimer) return;
  if (subtitlePrefRetries < 4) {
    subtitlePrefRetries += 1;
    subtitlePrefTimer = setTimeout(() => {
      subtitlePrefTimer = null;
      applySavedSubtitlePref();
    }, 400);
    return;
  }
  subtitlePrefApplied = true;
}

function applySavedPreferences() {
  applySavedAudioPref();
  applySavedSubtitlePref();
}

async function loadMeta() {
  if (metaRequested) return;
  metaRequested = true;
  const data = await fetchMetaData();
  applyMeta(data, true);
  metaLoaded = true;
  applySavedPreferences();
  maybeBegin();
  if (subtitleOpen) renderSubsMenu();
  if (playbackOpen) renderPlaybackMenu();
}

async function refreshSiteSubtitles() {
  if (!TOKEN) return;
  if (Date.now() - siteSubsFetchedAt < 2500) return;
  const data = await fetchMetaData(2500);
  if (!data) return;
  applyMeta(data, false);
  if (subtitleOpen) renderSubsMenu();
}

function sendPosition(extra) {
  if (!TOKEN) return;
  const q = new URLSearchParams();
  q.set('t', TOKEN);
  q.set('key', WATCH_KEY);
  if (!positionMetaSent && !(extra && extra.clear === '1')) {
    if (PAGE) q.set('page', PAGE);
    if (TITLE) q.set('title', TITLE);
    if (SRC) q.set('src', SRC);
    if (REF) q.set('ref', REF);
    if (TYPE) q.set('type', TYPE);
    positionMetaSent = true;
  }
  for (const [key, value] of Object.entries(extra || {})) q.set(key, value);
  fetch(`bvmedia://position/?${q.toString()}`, { keepalive: true }).catch(() => {});
}

function savePosition() {
  if (!TOKEN || resumeOpen) return;
  const time = Number(video.currentTime);
  const duration = Number(video.duration);
  if (video.ended || !Number.isFinite(time) || time < 1) return;
  if (!Number.isFinite(duration) || duration < 1) return;
  sendPosition({ p: time.toFixed(2), d: duration.toFixed(2) });
}

function clearSavedPosition() {
  sendPosition({ clear: '1' });
}

function resumeCandidate() {
  if (!savedPosition) return null;
  const time = Number(savedPosition.time);
  const savedDuration = Number(savedPosition.duration);
  const currentDuration = Number(video.duration);
  const duration = Number.isFinite(currentDuration) && currentDuration > 0 ? currentDuration : savedDuration;
  if (!Number.isFinite(time) || time < 10) return null;
  if (!Number.isFinite(duration) || duration < 1) return null;
  if (duration - time < 10) return null;
  if (Number.isFinite(currentDuration) && currentDuration > 0
    && Number.isFinite(savedDuration) && savedDuration > 0
    && Math.abs(currentDuration - savedDuration) > Math.max(30, savedDuration * 0.25)) return null;
  return { time };
}

/* ------------------------------ Playback start ------------------------------ */

function maybeBegin() {
  if (!metaLoaded || !mediaReady || playbackStarted || resumeOpen) return;
  const candidate = resumeCandidate();
  if (candidate) {
    if (RESUME) {
      playbackStarted = true;
      if (video.readyState < 3) showLoading();
      try { video.currentTime = candidate.time; } catch { /* ignore */ }
      video.play().catch(() => { /* the user can press play */ });
      return;
    }
    showResume(candidate);
    return;
  }
  beginPlayback();
}

function beginPlayback() {
  if (playbackStarted) return;
  playbackStarted = true;
  video.play().catch(() => { /* the user can press play */ });
}

function updateResumeNote() {
  if (resumeNote && savedPosition) {
    resumeNote.textContent = t('player.resumeNote', { time: fmtTime(savedPosition.time) });
  }
}

function showResume(candidate) {
  if (resumeOpen) return;
  resumeOpen = true;
  savedPosition = { ...(savedPosition || {}), time: candidate.time };
  video.pause();
  hideLoading();
  updateResumeNote();
  resumeEl.classList.remove('hidden');
  clearTimeout(hideTimer);
  bar.classList.remove('hidden');
}

function closeResume() {
  resumeOpen = false;
  resumeEl.classList.add('hidden');
  savedPosition = null;
}

document.getElementById('resume-go').addEventListener('click', () => {
  if (!resumeOpen) return;
  const target = Number(savedPosition && savedPosition.time) || 0;
  closeResume();
  playbackStarted = true;
  if (video.readyState < 3) showLoading();
  try { video.currentTime = target; } catch { /* ignore */ }
  video.play().catch(() => {});
  poke();
});

document.getElementById('resume-restart').addEventListener('click', () => {
  if (!resumeOpen) return;
  closeResume();
  playbackStarted = true;
  clearSavedPosition();
  if (video.readyState < 3) showLoading();
  try { video.currentTime = 0; } catch { /* ignore */ }
  video.play().catch(() => {});
  poke();
});

/* ------------------------------ Subtitles ------------------------------ */

function decodeSubtitleBuffer(buffer, mime) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  const charset = /charset\s*=\s*["']?([a-z0-9_-]+)/i.exec(String(mime || ''));
  if (charset) {
    try { return new TextDecoder(charset[1]).decode(bytes); } catch { /* fall through */ }
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* not UTF-8 */ }
  try { return new TextDecoder('windows-1256').decode(bytes); } catch { /* ignore */ }
  return new TextDecoder('utf-8').decode(bytes);
}

function stripUnsupportedCueTags(text) {
  return String(text || '').replace(/<\/?font[^>]*>/gi, '').replace(/\{\\[^}]*\}/g, '');
}

function toWebVtt(text) {
  let value = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (/^WEBVTT(?:\s|$)/i.test(value)) return stripUnsupportedCueTags(value) + '\n';

  const cues = [];
  for (const block of value.split(/\n{2,}/)) {
    const lines = block.split('\n');
    const timingIndex = lines.findIndex((line) => line.includes('-->'));
    if (timingIndex < 0) continue;
    const timing = lines[timingIndex].trim()
      .replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
      .replace(/(\d{1,2}:\d{2}),(\d{3})/g, '00:$1.$2');
    const body = lines.slice(timingIndex + 1).join('\n');
    cues.push(stripUnsupportedCueTags(`${timing}\n${body}`));
  }
  if (!cues.length) return '';
  return 'WEBVTT\n\n' + cues.join('\n\n') + '\n';
}

function guessSubtitleLanguage(filename) {
  const stem = String(filename || '').replace(/\.[^.]+$/, '');
  const match = /(?:^|[._\-\s])([a-z]{2})(?:[._\-\s]|$)/i.exec(stem);
  return match ? match[1].toLowerCase() : '';
}

function isCaptionTrack(track) {
  return Boolean(track) && (track.kind === 'subtitles' || track.kind === 'captions');
}

function captionTracks() {
  return [...video.textTracks].filter(isCaptionTrack);
}

function selectCaptionTrack(target, { persist = true } = {}) {
  for (const track of video.textTracks) {
    if (!isCaptionTrack(track)) continue;
    track.mode = track === target ? 'showing' : 'disabled';
  }
  subtitleNoticeKey = '';
  updateSubtitleButton();
  if (subtitleOpen) renderSubsMenu();
  if (persist && (subtitleMetaByTrack.get(target)?.url || !generatedSubtitleTracks.has(target))) {
    const pref = subtitlePrefForTrack(target);
    const meta = subtitleMetaByTrack.get(target);
    if (meta && meta.url) pref.url = meta.url;
    savePlayerPrefs({ subtitle: pref });
  }
}

function turnOffSubtitles({ persist = true } = {}) {
  for (const track of video.textTracks) {
    if (isCaptionTrack(track)) track.mode = 'disabled';
  }
  subtitleNoticeKey = '';
  updateSubtitleButton();
  if (subtitleOpen) renderSubsMenu();
  if (persist) savePlayerPrefs({ subtitle: { mode: 'off' } });
}

function updateSubtitleButton() {
  subsBtn.classList.toggle('on', captionTracks().some((track) => track.mode === 'showing'));
}

function addSubtitleTrack(label, lang, vttText, meta = {}) {
  const blob = new Blob([vttText], { type: 'text/vtt' });
  const objectUrl = URL.createObjectURL(blob);
  const el = document.createElement('track');
  el.kind = 'subtitles';
  el.label = String(label || t('player.subtitles')).slice(0, 100);
  if (lang) el.srclang = String(lang).slice(0, 20);
  el.src = objectUrl;
  video.appendChild(el);
  if (el.track) {
    generatedSubtitleTracks.add(el.track);
    if (meta.automatic || meta.url) {
      try { subtitleMetaByTrack.set(el.track, { automatic: Boolean(meta.automatic), url: meta.url || '' }); } catch { /* ignore */ }
    }
    selectCaptionTrack(el.track, { persist: false });
  }
  updateSubtitleButton();
  if (subtitleOpen) renderSubsMenu();
  return el;
}

async function fetchSubtitleText(url) {
  let lastError = null;
  for (const requestUrl of [proxiedSubtitle(url), url]) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch(requestUrl, { signal: controller.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const mime = res.headers.get('content-type') || '';
      const buffer = await res.arrayBuffer();
      if (buffer.byteLength > 5 * 1024 * 1024) throw new Error('too-big');
      const vtt = toWebVtt(decodeSubtitleBuffer(buffer, mime));
      if (!vtt) throw new Error('invalid');
      return vtt;
    } catch (e) {
      lastError = e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error('subtitle failed');
}

async function loadSiteSubtitle(sub, { restore = false } = {}) {
  if (!sub || subtitleBusyUrl) return;
  subtitleBusyUrl = sub.url;
  subtitleNoticeKey = 'player.subtitleLoading';
  renderSubsMenu();
  try {
    const vtt = await fetchSubtitleText(sub.url);
    const label = sub.label || sub.lang || t('player.subtitles');
    addSubtitleTrack(label, sub.lang, vtt, { automatic: sub.automatic, url: sub.url });
    loadedSubtitleUrls.add(sub.url);
    if (!restore) {
      savePlayerPrefs({
        subtitle: {
          mode: 'on',
          label,
          language: sub.lang || '',
          kind: 'subtitles',
          url: sub.url,
        },
      });
    }
    subtitleNoticeKey = '';
  } catch {
    subtitleNoticeKey = 'player.subtitleFailed';
  } finally {
    subtitleBusyUrl = '';
    renderSubsMenu();
  }
}

function addLocalSubtitleFile(file) {
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) {
    subtitleNoticeKey = 'player.subtitleTooBig';
    renderSubsMenu();
    return;
  }
  file.arrayBuffer().then((buffer) => {
    const vtt = toWebVtt(decodeSubtitleBuffer(buffer, file.type));
    if (!vtt) throw new Error('invalid');
    const label = String(file.name || '').replace(/\.[^.]+$/, '').replace(/[._-]+/g, ' ').trim()
      || t('player.subtitles');
    addSubtitleTrack(label, guessSubtitleLanguage(file.name), vtt, {});
    subtitleNoticeKey = '';
    renderSubsMenu();
  }).catch(() => {
    subtitleNoticeKey = 'player.subtitleInvalid';
    renderSubsMenu();
  });
}

function menuTitle(key) {
  const el = document.createElement('div');
  el.className = 'subs-title';
  el.textContent = t(key);
  return el;
}

function menuItem(label, options = {}) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'subs-item';
  btn.setAttribute('role', options.role || 'menuitemradio');
  if (options.checked !== undefined) btn.setAttribute('aria-checked', options.checked ? 'true' : 'false');
  btn.disabled = Boolean(options.disabled);

  const tick = document.createElement('span');
  tick.className = 'tick';
  tick.textContent = options.checked ? '✓' : '';
  const text = document.createElement('span');
  text.textContent = label;
  btn.append(tick, text);
  if (options.kind) {
    const kind = document.createElement('span');
    kind.className = 'subs-kind';
    kind.textContent = options.kind;
    btn.appendChild(kind);
  }
  if (typeof options.onClick === 'function') btn.addEventListener('click', options.onClick);
  return btn;
}

function languageDisplayName(code) {
  const raw = String(code || '').trim();
  if (!raw) return '';
  try {
    const uiLang = window.daveI18n && typeof window.daveI18n.getLanguage === 'function'
      ? window.daveI18n.getLanguage()
      : 'en';
    const name = new Intl.DisplayNames([uiLang === 'ar' ? 'ar' : 'en'], { type: 'language' }).of(raw);
    if (name && name.toLowerCase() !== raw.toLowerCase()) return name;
  } catch { /* ignore */ }
  return '';
}

function subtitleDisplayLabel(label, lang) {
  const raw = String(label || '').trim();
  const code = String(lang || '').trim();
  if (code) {
    const looksLikeCode = !raw || raw.toLowerCase() === code.toLowerCase()
      || /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})?$/i.test(raw);
    if (looksLikeCode) {
      const name = languageDisplayName(code);
      if (name) return name;
    }
  }
  return raw || code || t('player.subtitles');
}

function renderSubsMenu() {
  if (!subsList) return;
  subsList.textContent = '';
  updateSubtitleButton();

  const tracks = captionTracks();
  const active = tracks.find((track) => track.mode === 'showing') || null;
  if (tracks.length) {
    subsList.appendChild(menuTitle('player.fromVideo'));
    subsList.appendChild(menuItem(t('player.off'), {
      checked: !active,
      onClick: () => turnOffSubtitles(),
    }));
    for (const track of tracks) {
      const meta = subtitleMetaByTrack.get(track);
      let kindLabel = track.kind === 'captions' ? t('player.captions') : '';
      if (meta && meta.automatic) kindLabel = kindLabel ? `${kindLabel} · ${t('player.auto')}` : t('player.auto');
      subsList.appendChild(menuItem(subtitleDisplayLabel(track.label, track.language), {
        checked: track.mode === 'showing',
        kind: kindLabel,
        disabled: Boolean(subtitleBusyUrl),
        onClick: () => selectCaptionTrack(track),
      }));
    }
  }

  const pending = siteSubtitles.filter((sub) => !loadedSubtitleUrls.has(sub.url));
  if (pending.length) {
    subsList.appendChild(menuTitle('player.fromPage'));
    for (const sub of pending) {
      subsList.appendChild(menuItem(subtitleDisplayLabel(sub.label, sub.lang), {
        role: 'menuitem',
        kind: sub.automatic ? t('player.auto') : '',
        disabled: Boolean(subtitleBusyUrl),
        onClick: () => { loadSiteSubtitle(sub).catch(() => {}); },
      }));
    }
  }

  if (!tracks.length && !pending.length) {
    const empty = document.createElement('div');
    empty.className = 'subs-empty';
    empty.textContent = t('player.noSubtitles');
    subsList.appendChild(empty);
  }

  subsNote.textContent = subtitleNoticeKey ? t(subtitleNoticeKey) : '';
}

function openSubsMenu() {
  if (subtitleOpen) return;
  closePlaybackMenu(true);
  subtitleOpen = true;
  subtitleNoticeKey = '';
  subsMenu.classList.remove('hidden');
  subsBtn.setAttribute('aria-expanded', 'true');
  clearTimeout(hideTimer);
  bar.classList.remove('hidden');
  hint.classList.add('hidden');
  renderSubsMenu();
  refreshSiteSubtitles().catch(() => {});
}

function closeSubsMenu(silent = false) {
  if (!subtitleOpen) return;
  subtitleOpen = false;
  subsMenu.classList.add('hidden');
  subsBtn.setAttribute('aria-expanded', 'false');
  if (!silent) poke();
}

subsBtn.addEventListener('click', () => {
  if (subtitleOpen) closeSubsMenu();
  else openSubsMenu();
});

subsLoad.addEventListener('click', () => {
  subtitleNoticeKey = '';
  subsFile.value = '';
  subsFile.click();
});

subsFile.addEventListener('change', () => {
  const file = subsFile.files && subsFile.files[0];
  subsFile.value = '';
  addLocalSubtitleFile(file);
});

video.textTracks.addEventListener('addtrack', () => {
  updateSubtitleButton();
  if (subtitleOpen) renderSubsMenu();
  applySavedPreferences();
});
video.textTracks.addEventListener('removetrack', () => {
  updateSubtitleButton();
  if (subtitleOpen) renderSubsMenu();
});

function clickInside(e, element) {
  if (!element) return false;
  try {
    if (typeof e.composedPath === 'function' && e.composedPath().includes(element)) return true;
  } catch { /* ignore */ }
  return element.contains(e.target);
}

document.addEventListener('click', (e) => {
  if (subtitleOpen && !subsMenu.contains(e.target) && !subsBtn.contains(e.target)) {
    closeSubsMenu();
  }
  if (playbackOpen && !clickInside(e, playbackMenu) && !clickInside(e, playbackBtn)) {
    closePlaybackMenu();
  }
});

/* --------------------------- Playback options --------------------------- */

function applyPlaybackRate() {
  try {
    if (video && Math.abs(Number(video.playbackRate) - playbackRate) > 0.001) {
      video.playbackRate = playbackRate;
    }
  } catch { /* ignore */ }
}

function savePlaybackRate() {
  if (!TOKEN) return;
  const q = new URLSearchParams();
  q.set('t', TOKEN);
  q.set('v', String(playbackRate));
  fetch(`bvmedia://rate/?${q.toString()}`, { keepalive: true }).catch(() => {});
}

function setPlaybackRate(value) {
  const next = Number(value);
  if (!PLAYBACK_RATES.includes(next)) return;
  playbackRate = next;
  playbackRateTouched = true;
  applyPlaybackRate();
  savePlaybackRate();
  if (playbackOpen) renderPlaybackMenu();
}

function menuSeparator() {
  const el = document.createElement('div');
  el.className = 'subs-sep';
  return el;
}

function bitrateLabel(value) {
  const bps = Number(value) || 0;
  if (bps <= 0) return '';
  if (bps >= 1000000) return `${(bps / 1000000).toFixed(1)} Mbps`;
  return `${Math.max(1, Math.round(bps / 1000))} kbps`;
}

function qualityHeight(track) {
  const width = Number(track && track.width) || 0;
  const height = Number(track && track.height) || 0;
  if (!width && !height) return 0;
  return Math.max(height, Math.round(width * 9 / 16));
}

function videoQualityChoices() {
  if (!shakaPlayer) return [];
  let tracks = [];
  try { tracks = shakaPlayer.getVideoTracks() || []; } catch { return []; }
  const groups = new Map();
  for (const track of tracks) {
    const height = qualityHeight(track);
    if (!height) continue;
    const current = groups.get(height);
    if (!current || Number(track.bandwidth || 0) > Number(current.bandwidth || 0)) {
      groups.set(height, track);
    }
  }
  return [...groups.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([height, track]) => ({ height, track }));
}

function activeVideoTrack() {
  if (!shakaPlayer) return null;
  try { return (shakaPlayer.getVideoTracks() || []).find((track) => track.active) || null; } catch { return null; }
}

function selectVideoQuality(track) {
  if (!shakaPlayer || !track) return;
  try {
    shakaPlayer.configure('abr.enabled', false);
    shakaPlayer.selectVideoTrack(track, true);
    setTimeout(() => {
      if (playbackOpen) renderPlaybackMenu();
      applyPlaybackRate();
    }, 200);
  } catch (e) {
    report('QUALITY_ERROR', { error: String((e && e.message) || e).slice(0, 160) });
  }
}

function enableAutoQuality() {
  if (!shakaPlayer) return;
  try { shakaPlayer.configure('abr.enabled', true); } catch { /* ignore */ }
  if (playbackOpen) renderPlaybackMenu();
}

function audioCodecLabel(codecs) {
  const value = String(codecs || '').toLowerCase();
  if (value.includes('ec-3')) return 'DD+';
  if (value.includes('ac-3')) return 'Dolby';
  if (value.includes('mp4a')) return 'AAC';
  if (value.includes('opus')) return 'Opus';
  if (value.includes('flac')) return 'FLAC';
  return '';
}

function audioKind(track) {
  const channels = Number(track && track.channelsCount) || 0;
  return [audioCodecLabel(track && track.codecs), channels ? `${channels}ch` : ''].filter(Boolean).join(' · ');
}

function audioDisplayLabel(track) {
  const code = String(track && track.language || '').trim();
  const raw = String(track && track.label || '').trim();
  const knownCode = Boolean(code) && !/^und$/i.test(code);
  const language = knownCode ? languageDisplayName(code) : '';
  if (raw && !/^(?:stream|audio|track)[_\s-]?\d+$/i.test(raw)) {
    if (!language) return raw;
    if (raw.toLowerCase().includes(language.toLowerCase())) return raw;
    return `${language} — ${raw}`;
  }
  return language || raw || (knownCode ? code : '') || t('player.audio');
}

function audioChoices() {
  if (!shakaPlayer) return [];
  let tracks = [];
  try { tracks = shakaPlayer.getAudioTracks() || []; } catch { return []; }
  const grouped = new Map();
  for (const track of tracks) {
    const raw = String(track.label || '').trim().toLowerCase();
    const meaningfulLabel = /^(?:stream|audio|track)[_\s-]?\d+$/i.test(raw) ? '' : raw;
    const key = [
      String(track.language || ''),
      meaningfulLabel,
      Array.isArray(track.roles) ? track.roles.join(',') : '',
    ].join('|');
    const existing = grouped.get(key);
    if (!existing || (track.active && !existing.active)
      || (!existing.active && Number(track.channelsCount || 0) > Number(existing.channelsCount || 0))) {
      grouped.set(key, track);
    }
  }
  return [...grouped.values()];
}

function selectAudioTrackChoice(track, { persist = true } = {}) {
  if (!shakaPlayer || !track) return;
  try {
    if (persist) savePlayerPrefs({ audio: audioPrefForTrack(track) });
    shakaPlayer.selectAudioTrack(track);
    setTimeout(() => {
      if (playbackOpen) renderPlaybackMenu();
      applyPlaybackRate();
    }, 200);
  } catch (e) {
    report('AUDIO_ERROR', { error: String((e && e.message) || e).slice(0, 160) });
  }
}

function renderPlaybackMenu() {
  if (!playbackList) return;
  playbackList.textContent = '';

  const qualityChoices = videoQualityChoices();
  let abr = true;
  try { abr = !shakaPlayer || shakaPlayer.getConfiguration().abr.enabled !== false; } catch { /* ignore */ }
  const activeVideo = activeVideoTrack();
  const activeHeight = activeVideo ? qualityHeight(activeVideo) : 0;

  if (qualityChoices.length > 1) {
    playbackList.appendChild(menuTitle('player.quality'));
    const auto = menuItem(t('player.qualityAuto'), {
      checked: abr,
      onClick: enableAutoQuality,
    });
    auto.dataset.quality = 'auto';
    playbackList.appendChild(auto);
    for (const choice of qualityChoices) {
      const item = menuItem(`${choice.height}p`, {
        checked: !abr && activeHeight === choice.height,
        kind: bitrateLabel(choice.track.bandwidth),
        onClick: () => selectVideoQuality(choice.track),
      });
      item.dataset.quality = String(choice.height);
      item.dataset.height = String(choice.height);
      item.dataset.bandwidth = String(choice.track.bandwidth || '');
      playbackList.appendChild(item);
    }
  }

  if (playbackList.children.length) playbackList.appendChild(menuSeparator());
  playbackList.appendChild(menuTitle('player.speed'));
  const rateRow = document.createElement('div');
  rateRow.className = 'rate-row';
  for (const rate of PLAYBACK_RATES) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'rate-chip';
    chip.setAttribute('role', 'menuitemradio');
    chip.setAttribute('aria-checked', Math.abs(playbackRate - rate) < 0.001 ? 'true' : 'false');
    chip.dataset.rate = String(rate);
    chip.textContent = `${rate}×`;
    chip.addEventListener('click', () => setPlaybackRate(rate));
    rateRow.appendChild(chip);
  }
  playbackList.appendChild(rateRow);

  const audioTracks = audioChoices();
  if (audioTracks.length > 1) {
    playbackList.appendChild(menuSeparator());
    playbackList.appendChild(menuTitle('player.audio'));
    audioTracks.forEach((track, index) => {
      const item = menuItem(audioDisplayLabel(track), {
        checked: Boolean(track.active),
        kind: audioKind(track),
        onClick: () => selectAudioTrackChoice(track),
      });
      item.dataset.audioIndex = String(index);
      item.dataset.audioLanguage = String(track.language || '');
      playbackList.appendChild(item);
    });
  }
}

function openPlaybackMenu() {
  if (playbackOpen) return;
  closeSubsMenu(true);
  playbackOpen = true;
  playbackBtn.setAttribute('aria-expanded', 'true');
  playbackMenu.classList.remove('hidden');
  clearTimeout(hideTimer);
  bar.classList.remove('hidden');
  hint.classList.add('hidden');
  renderPlaybackMenu();
}

function closePlaybackMenu(silent = false) {
  if (!playbackOpen) return;
  playbackOpen = false;
  playbackBtn.setAttribute('aria-expanded', 'false');
  playbackMenu.classList.add('hidden');
  if (!silent) poke();
}

playbackBtn.addEventListener('click', () => {
  if (playbackOpen) closePlaybackMenu();
  else openPlaybackMenu();
});

function pictureInPictureAvailable() {
  return Boolean(document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function');
}

function updatePipButton() {
  const active = document.pictureInPictureElement === video;
  const key = active ? 'player.pictureInPictureExit' : 'player.pictureInPicture';
  pipBtn.classList.toggle('on', active);
  pipBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
  pipBtn.setAttribute('data-i18n-title', key);
  pipBtn.setAttribute('data-i18n-aria', key);
  pipBtn.title = t(key);
  pipBtn.setAttribute('aria-label', t(key));
}

function togglePictureInPicture() {
  if (!pictureInPictureAvailable()) return;
  try {
    if (document.pictureInPictureElement) {
      document.exitPictureInPicture().catch(() => {});
    } else {
      video.requestPictureInPicture().catch((error) => {
        report('PIP_ERROR', { error: String((error && error.message) || error).slice(0, 160) });
      });
    }
  } catch (error) {
    report('PIP_ERROR', { error: String((error && error.message) || error).slice(0, 160) });
  }
}

video.addEventListener('enterpictureinpicture', updatePipButton);
video.addEventListener('leavepictureinpicture', updatePipButton);
pipBtn.addEventListener('click', togglePictureInPicture);
if (pictureInPictureAvailable()) {
  pipBtn.classList.remove('hidden');
  updatePipButton();
}

setInterval(updateSubtitleButton, 2000);
setInterval(() => {
  if (!video.paused && !video.ended && !resumeOpen) savePosition();
}, 5000);

/* ------------------------------ Playback source ------------------------------ */

function init() {
  if (!SRC) {
    showMessage(t('player.noLinkTitle'), t('player.noLinkBody'));
    return;
  }
  if (TITLE) {
    titleEl.textContent = TITLE;
    titleEl.removeAttribute('data-i18n');
    document.title = `${TITLE} — ${t('player.title')}`;
  }

  showLoading();

  // If the wait exceeds 20 seconds, keep the user informed
  setTimeout(() => {
    if (!msg.classList.contains('show') && video.readyState < 3) {
      loadingNote.textContent = t('player.slow');
    }
  }, 20000);

  video.addEventListener('canplay', hideLoading, { once: true });
  video.addEventListener('playing', hideLoading, { once: true });
  video.addEventListener('loadedmetadata', () => {
    mediaReady = true;
    applyPlaybackRate();
    applySavedPreferences();
    maybeBegin();
  });
  video.addEventListener('canplay', () => {
    mediaReady = true;
    maybeBegin();
  });

  loadMeta().catch(() => {});

  if (TYPE === 'hls' || TYPE === 'dash') {
    startShaka();
  } else {
    // Direct files: try the original URL first (full Range/seek support),
    // and switch to the proxy only if the server rejects it (hotlink protection)
    video.src = SRC;
  }
}

/* --------------------------- Adaptive playback (Shaka) --------------------------- */

function restoreOriginalUri(uri) {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol === 'bvmedia:' && parsed.host === 'media') {
      return parsed.searchParams.get('u') || uri;
    }
  } catch { /* ignore */ }
  return uri;
}

function registerShakaProxyScheme() {
  if (shakaProxyRegistered) return true;
  const net = window.shaka && window.shaka.net;
  if (!net || !net.NetworkingEngine || !net.HttpFetchPlugin
    || typeof net.HttpFetchPlugin.parse !== 'function') return false;
  try {
    const priority = net.NetworkingEngine.PluginPriority
      ? net.NetworkingEngine.PluginPriority.PREFERRED
      : 2;
    net.NetworkingEngine.registerScheme('bvmedia', net.HttpFetchPlugin.parse, priority, true, false);
    shakaProxyRegistered = true;
    return true;
  } catch { return false; }
}

function shakaErrorStatus(error) {
  if (!error || Number(error.code) !== 1001 || !Array.isArray(error.data)) return 0;
  const status = Number(error.data[1]);
  return status >= 100 && status <= 599 ? status : 0;
}

function shakaErrorDetail(error, status) {
  const code = Number(error && error.code) || 0;
  let host = '';
  try {
    const uri = Array.isArray(error && error.data) ? error.data[0] : '';
    host = new URL(restoreOriginalUri(String(uri || SRC))).hostname;
  } catch { /* ignore */ }
  return [`Shaka ${code}`, status ? `HTTP ${status}` : '', host].filter(Boolean).join(' · ');
}

function normalizeSegmentMime(response) {
  if (!response || !response.headers) return;
  const key = Object.keys(response.headers).find((name) => name.toLowerCase() === 'content-type');
  const value = String(key ? response.headers[key] : '').toLowerCase();
  // Some HLS servers prepend a small BMP header to MPEG-TS segments and serve
  // them as images. Shaka's TS parser tolerates the header, but it needs the
  // segment MIME type to be recognized as TS before it will allow playback.
  if (!/^image\/bmp(?:;|$)/.test(value)) return;
  if (key) response.headers[key] = 'video/mp2t';
  else response.headers['content-type'] = 'video/mp2t';
}

function autoSelectDefaultText() {
  if (!shakaPlayer) return;
  try {
    const tracks = shakaPlayer.getTextTracks();
    if (!tracks.length || tracks.some((track) => track.active)) return;
    const primary = tracks.find((track) => track.primary);
    if (!primary) return;
    shakaPlayer.selectTextTrack(primary);
    updateSubtitleButton();
    if (subtitleOpen) renderSubsMenu();
  } catch { /* ignore */ }
}

function startShaka() {
  const shaka = window.shaka;
  if (!shaka || !shaka.Player) {
    showMessage(t('player.streamFailTitle'), t('player.streamFailBody'), 'Shaka Player unavailable');
    return;
  }

  try {
    if (shaka.polyfill && typeof shaka.polyfill.installAll === 'function') shaka.polyfill.installAll();
  } catch { /* ignore */ }

  if (typeof shaka.Player.isBrowserSupported === 'function' && !shaka.Player.isBrowserSupported()) {
    showMessage(t('player.streamFailTitle'), t('player.streamFailBody'), 'MSE is not supported');
    return;
  }
  if (!DIRECT && !registerShakaProxyScheme()) {
    showMessage(t('player.streamFailTitle'), t('player.streamFailBody'), 'Media proxy scheme unavailable');
    return;
  }

  const player = new shaka.Player();
  shakaPlayer = player;
  shakaFailed = false;

  const fail = (titleKey, bodyKey, detail) => {
    if (shakaFailed) return;
    shakaFailed = true;
    shakaReady = false;
    try { player.destroy(); } catch { /* ignore */ }
    if (shakaPlayer === player) shakaPlayer = null;
    showMessage(t(titleKey), t(bodyKey), detail);
  };

  const handleError = (error) => {
    if (!error) return;
    const code = Number(error.code) || 0;
    const severity = Number(error.severity) || 0;
    const critical = shaka.util && shaka.util.Error && shaka.util.Error.Severity
      ? shaka.util.Error.Severity.CRITICAL : 2;
    const status = shakaErrorStatus(error);
    const detail = shakaErrorDetail(error, status);
    report('SHAKA_ERROR', {
      code,
      category: Number(error.category) || 0,
      severity,
      status,
      data: Array.isArray(error.data)
        ? error.data.slice(0, 5).map((item) => (typeof item === 'string' ? item.slice(0, 160) : typeof item))
        : [],
      direct: DIRECT,
    });
    if (!code && !severity) {
      fail('player.streamFailTitle', 'player.streamFailBody', String((error && error.message) || error));
      return;
    }
    if (severity < critical || shakaFailed) return;

    if (code === 1001) {
      if (status === 401 || status === 403 || status === 410) {
        fail('player.expiredTitle', 'player.expiredBody', detail);
        return;
      }
      if (status === 404) {
        fail('player.notFoundTitle', 'player.notFoundBody', detail);
        return;
      }
    }
    if (code >= 6000 && code < 7000) {
      fail('player.videoFailTitle', 'player.videoFailBody', detail);
      return;
    }
    if (code >= 3000 && code < 4000) {
      fail('player.decodeTitle', 'player.decodeBody', detail);
      return;
    }
    if (code >= 1000 && code < 2000) {
      if (!DIRECT) {
        let next = null;
        try {
          next = new URL(location.href);
          next.searchParams.set('direct', '1');
        } catch { /* ignore */ }
        if (next) {
          report('FALLBACK_DIRECT', { detail });
          shakaFailed = true;
          location.replace(next.href);
          return;
        }
      }
      fail('player.networkTitle', 'player.networkBody', detail);
      return;
    }
    fail('player.streamFailTitle', 'player.streamFailBody', detail);
  };

  player.addEventListener('error', (event) => handleError(event.detail));

  (async () => {
    try {
      await player.attach(video);
      const net = player.getNetworkingEngine();
      if (net) {
        if (!DIRECT) {
          net.registerRequestFilter((type, request) => {
            if (!request || !Array.isArray(request.uris)) return;
            request.uris = request.uris.map((uri) => (/^https?:\/\//i.test(uri) ? proxied(uri) : uri));
          });
          net.registerResponseFilter((type, response) => {
            if (!response) return;
            if (response.uri) response.uri = restoreOriginalUri(response.uri);
            if (response.originalUri) response.originalUri = restoreOriginalUri(response.originalUri);
            if (Number(type) === 1 && TYPE === 'hls') normalizeSegmentMime(response);
          });
        }
      }
      player.configure({
        streaming: {
          bufferingGoal: 60,
          bufferBehind: 30,
        },
      });
      await player.load(SRC, null, TYPE === 'dash' ? 'application/dash+xml' : 'application/x-mpegurl');
      if (!shakaFailed) {
        shakaReady = true;
        autoSelectDefaultText();
        applySavedPreferences();
        applyPlaybackRate();
        if (playbackOpen) renderPlaybackMenu();
      }
    } catch (error) {
      handleError(error);
    }
  })();
}

/* ------------------------------ Controls ------------------------------ */

document.getElementById('back').addEventListener('click', () => history.back());

video.addEventListener('play', () => {
  playbackStarted = true;
  if (resumeOpen) {
    // The user pressed the native play button while the resume prompt was up.
    closeResume();
    clearSavedPosition();
  }
  poke();
});

video.addEventListener('pause', () => {
  clearTimeout(hideTimer);
  bar.classList.remove('hidden');
  if (!resumeOpen && !video.ended) savePosition();
});

video.addEventListener('ended', () => {
  closeResume();
  clearTimeout(hideTimer);
  bar.classList.remove('hidden');
  clearSavedPosition();
});

window.addEventListener('pagehide', () => {
  if (!resumeOpen && !video.ended && !video.paused) savePosition();
});

let triedProxy = false;

video.addEventListener('error', () => {
  if (TYPE === 'hls' || TYPE === 'dash') return; // Shaka handles stream errors

  if (!triedProxy) {
    triedProxy = true;
    const wasStarted = playbackStarted && !resumeOpen;
    video.src = proxied(SRC);
    video.load();
    if (wasStarted) video.play().catch(() => {});
    return;
  }

  const err = video.error;
  report('VIDEO_ERROR', { code: err && err.code, src: String(video.currentSrc).slice(0, 60), direct: DIRECT });
  const codes = { 1: t('player.code.cancelled'), 2: t('player.code.network'), 3: t('player.code.decode'), 4: t('player.code.format') };
  showMessage(t('player.videoFailTitle'), t('player.videoFailBody'),
    err ? `${codes[err.code] || t('player.code.error')} (${err.code})` : '');
});

function seekBy(delta) {
  try {
    const end = Number.isFinite(video.duration)
      ? video.duration
      : (video.seekable.length ? video.seekable.end(video.seekable.length - 1) : NaN);
    if (!Number.isFinite(end)) {
      video.currentTime += delta;
      return;
    }
    video.currentTime = Math.max(0, Math.min(end, video.currentTime + delta));
  } catch { /* ignore */ }
}

/* Clicking a control should not leave keyboard focus behind. Chromium's native
   video controls keep the <video> focused and then consume Space and the arrow
   keys before the page sees them, so drop mouse focus from the video. Focus
   reached with Tab is kept for normal keyboard navigation. */
let lastTabKeyAt = 0;
document.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') lastTabKeyAt = Date.now();
}, true);
video.addEventListener('focus', () => {
  if (Date.now() - lastTabKeyAt < 150) return;
  setTimeout(() => {
    if (document.activeElement === video) video.blur();
  }, 0);
});

/* The same for the player's own controls: after a pointer click, return focus
   to the page so the shortcuts work immediately. Keyboard activation keeps
   focus for accessibility. */
document.addEventListener('click', (e) => {
  if (!e.isTrusted || e.button !== 0 || e.detail === 0) return;
  const active = document.activeElement;
  if (!active || active === document.body || typeof active.matches !== 'function') return;
  if (!active.matches('button, a, summary, [role="button"]')) return;
  setTimeout(() => {
    if (document.activeElement === active) active.blur();
  }, 0);
});

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const target = e.target;
  if (target && target.closest && target.closest('input,textarea,select,[contenteditable="true"]')) return;
  const k = e.key.toLowerCase();
  if (k === ' ' && target && target.closest && target.closest('button,a')) return;
  if (k === ' ' || k === 'k') { e.preventDefault(); if (video.paused) video.play(); else video.pause(); }
  else if (k === 'arrowright') { e.preventDefault(); seekBy(5); }
  else if (k === 'arrowleft') { e.preventDefault(); seekBy(-5); }
  else if (k === 'j') { e.preventDefault(); seekBy(-10); }
  else if (k === 'l') { e.preventDefault(); seekBy(10); }
  else if (k === 'arrowup') { e.preventDefault(); video.volume = Math.min(1, video.volume + 0.1); }
  else if (k === 'arrowdown') { e.preventDefault(); video.volume = Math.max(0, video.volume - 0.1); }
  else if (k === 'f') { e.preventDefault(); if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen(); }
  else if (k === 'm') { e.preventDefault(); video.muted = !video.muted; }
  else if (k === 'p') {
    if (pictureInPictureAvailable()) {
      e.preventDefault();
      togglePictureInPicture();
    }
  }
  else if (k === 'escape') {
    if (subtitleOpen) closeSubsMenu();
    else if (playbackOpen) closePlaybackMenu();
  }
});

function poke() {
  bar.classList.remove('hidden');
  hint.classList.add('hidden');
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (!video.paused && !subtitleOpen && !playbackOpen) bar.classList.add('hidden');
  }, 2600);
}
document.addEventListener('mousemove', poke);
document.addEventListener('click', poke);

init();

window.addEventListener('dave:language', () => {
  try {
    if (TITLE) titleEl.textContent = TITLE;
    document.title = TITLE ? `${TITLE} — ${t('player.title')}` : t('player.title');
  } catch { /* ignore */ }
  if (resumeOpen) updateResumeNote();
  if (subtitleOpen) renderSubsMenu();
  if (playbackOpen) renderPlaybackMenu();
  updatePipButton();
});
