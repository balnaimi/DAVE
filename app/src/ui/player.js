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

const DIRECT = params.get('direct') === '1';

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
let hideTimer = null;
const loadedSubtitleUrls = new Set();
const subtitleMetaByTrack = new WeakMap();

function report(kind, info) {
  try {
    const line = `${kind} ${JSON.stringify(info)}`;
    fetch(`bvmedia://log/?e=${encodeURIComponent(line.slice(0, 700))}&t=${encodeURIComponent(TOKEN)}`).catch(() => {});
  } catch { /* ignore */ }
}

function showMessage(title, body, detail) {
  msgTitle.textContent = title;
  msgBody.textContent = body;
  document.getElementById('msg-url').textContent = detail || SRC;
  loading.classList.remove('show');
  msg.classList.add('show');
  bar.classList.remove('hidden');
}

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
  if (Array.isArray(data.subtitles)) siteSubtitles = normalizeSiteSubtitles(data.subtitles);
  siteSubsFetchedAt = Date.now();
}

async function loadMeta() {
  if (metaRequested) return;
  metaRequested = true;
  const data = await fetchMetaData();
  applyMeta(data, true);
  metaLoaded = true;
  maybeBegin();
  if (subtitleOpen) renderSubsMenu();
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

function selectCaptionTrack(target) {
  for (const track of video.textTracks) {
    if (!isCaptionTrack(track)) continue;
    track.mode = track === target ? 'showing' : 'disabled';
  }
  subtitleNoticeKey = '';
  updateSubtitleButton();
  if (subtitleOpen) renderSubsMenu();
}

function turnOffSubtitles() {
  for (const track of video.textTracks) {
    if (isCaptionTrack(track)) track.mode = 'disabled';
  }
  subtitleNoticeKey = '';
  updateSubtitleButton();
  if (subtitleOpen) renderSubsMenu();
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
    if (meta.automatic || meta.url) {
      try { subtitleMetaByTrack.set(el.track, { automatic: Boolean(meta.automatic), url: meta.url || '' }); } catch { /* ignore */ }
    }
    selectCaptionTrack(el.track);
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

async function loadSiteSubtitle(sub) {
  if (!sub || subtitleBusyUrl) return;
  subtitleBusyUrl = sub.url;
  subtitleNoticeKey = 'player.subtitleLoading';
  renderSubsMenu();
  try {
    const vtt = await fetchSubtitleText(sub.url);
    const label = sub.label || sub.lang || t('player.subtitles');
    addSubtitleTrack(label, sub.lang, vtt, { automatic: sub.automatic, url: sub.url });
    loadedSubtitleUrls.add(sub.url);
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

function subtitleDisplayLabel(label, lang) {
  const raw = String(label || '').trim();
  const code = String(lang || '').trim();
  if (code) {
    const looksLikeCode = !raw || raw.toLowerCase() === code.toLowerCase()
      || /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})?$/i.test(raw);
    if (looksLikeCode) {
      try {
        const uiLang = window.daveI18n && typeof window.daveI18n.getLanguage === 'function'
          ? window.daveI18n.getLanguage()
          : 'en';
        const name = new Intl.DisplayNames([uiLang === 'ar' ? 'ar' : 'en'], { type: 'language' }).of(code);
        if (name && name.toLowerCase() !== code.toLowerCase()) return name;
      } catch { /* ignore */ }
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
      onClick: turnOffSubtitles,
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
});
video.textTracks.addEventListener('removetrack', () => {
  updateSubtitleButton();
  if (subtitleOpen) renderSubsMenu();
});

document.addEventListener('click', (e) => {
  if (!subtitleOpen) return;
  if (subsMenu.contains(e.target) || subsBtn.contains(e.target)) return;
  closeSubsMenu();
});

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
    maybeBegin();
  });
  video.addEventListener('canplay', () => {
    mediaReady = true;
    maybeBegin();
  });

  loadMeta().catch(() => {});

  if (TYPE === 'hls') {
    startHls();
  } else if (TYPE === 'dash') {
    showMessage(t('player.dashTitle'), t('player.dashBody'));
  } else {
    // Direct files: try the original URL first (full Range/seek support),
    // and switch to the proxy only if the server rejects it (hotlink protection)
    video.src = SRC;
  }
}

/* ------------------------------ HLS ------------------------------ */

function startHls() {
  if (!(window.Hls && window.Hls.isSupported())) {
    video.src = proxied(SRC);
    return;
  }

  // Route every request through the proxy and restore the original URL so relative URLs resolve correctly
  class ProxyLoader extends window.Hls.DefaultConfig.loader {
    load(context, config, callbacks) {
      const original = context.url;
      context.url = proxied(original);
      const onSuccess = callbacks.onSuccess;
      callbacks.onSuccess = function patched(response, stats, ctx, details) {
        try {
          response.url = original;
          ctx.url = original;
        } catch { /* ignore */ }
        return onSuccess.call(this, response, stats, ctx, details);
      };
      super.load(context, config, callbacks);
    }
  }

  const hls = new window.Hls({
    loader: ProxyLoader,
    pLoader: ProxyLoader,
    fLoader: ProxyLoader,
    enableWorker: true,
    lowLatencyMode: false,
    maxBufferLength: 60,
    backBufferLength: 30,
  });

  let networkRetries = 0;
  let mediaRetries = 0;

  const fail = (title, body, detail) => {
    try { hls.destroy(); } catch { /* ignore */ }
    showMessage(title, body, detail);
  };

  hls.on(window.Hls.Events.ERROR, (_evt, data) => {
    if (!data) return;
    report('HLS_ERROR', {
      type: data.type, details: data.details, fatal: Boolean(data.fatal),
      status: data.response && data.response.code, url: String(data.url || '').slice(0, 160),
      direct: DIRECT,
    });
    if (!data.fatal) return;

    const status = data.response && data.response.code;
    let host = '';
    try { host = new URL(data.url || data.frag && data.frag.url || SRC).hostname; } catch { /* ignore */ }
    const detail = [data.details, status ? `HTTP ${status}` : '', host].filter(Boolean).join(' · ');

    if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
      if (status === 403 || status === 401 || status === 410) {
        fail(t('player.expiredTitle'), t('player.expiredBody'), detail);
        return;
      }
      if (status === 404) {
        fail(t('player.notFoundTitle'), t('player.notFoundBody'), detail);
        return;
      }
      networkRetries += 1;

      // After 3 proxy attempts: try a direct connection (some CDNs allow it)
      if (networkRetries > 3 && !DIRECT) {
        report('FALLBACK_DIRECT', { detail });
        const next = new URL(location.href);
        next.searchParams.set('direct', '1');
        location.replace(next.href);
        return;
      }

      if (networkRetries <= 3) {
        const why = data.details || (status ? `HTTP ${status}` : t('player.networkError'));
        showLoading(t('player.retryProgress', { why, n: networkRetries }));
        // Growing delay: the CDN may still be releasing the previous player session
        setTimeout(() => { try { hls.startLoad(); } catch { /* ignore */ } }, 1200 * networkRetries);
        return;
      }
      fail(t('player.networkTitle'), t('player.networkBody'), detail);
      return;
    }

    if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
      mediaRetries += 1;
      if (mediaRetries <= 2) {
        try { hls.recoverMediaError(); } catch { /* ignore */ }
        return;
      }
      fail(t('player.decodeTitle'), t('player.decodeBody'), detail);
      return;
    }

    fail(t('player.streamFailTitle'), t('player.streamFailBody'), detail);
  });

  hls.loadSource(SRC); // ProxyLoader handles rewriting and forwarding
  hls.attachMedia(video);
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
  if (TYPE === 'hls') return; // hls.js handles stream errors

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

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const target = e.target;
  if (target && target.closest && target.closest('input,textarea,select,[contenteditable="true"]')) return;
  const k = e.key.toLowerCase();
  if (k === ' ' && target && target.closest && target.closest('button,a')) return;
  if (k === ' ' || k === 'k') { e.preventDefault(); if (video.paused) video.play(); else video.pause(); }
  else if (k === 'arrowright') { e.preventDefault(); seekBy(5); }
  else if (k === 'arrowleft') { e.preventDefault(); seekBy(-5); }
  else if (k === 'arrowup') { e.preventDefault(); video.volume = Math.min(1, video.volume + 0.1); }
  else if (k === 'arrowdown') { e.preventDefault(); video.volume = Math.max(0, video.volume - 0.1); }
  else if (k === 'f') { e.preventDefault(); if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen(); }
  else if (k === 'm') { e.preventDefault(); video.muted = !video.muted; }
  else if (k === 'escape' && subtitleOpen) { closeSubsMenu(); }
});

function poke() {
  bar.classList.remove('hidden');
  hint.classList.add('hidden');
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (!video.paused && !subtitleOpen) bar.classList.add('hidden');
  }, 2600);
}
document.addEventListener('mousemove', poke);
document.addEventListener('click', poke);

init();

window.addEventListener('dave:language', () => {
  try {
    document.title = TITLE ? `${TITLE} — ${t('player.title')}` : t('player.title');
  } catch { /* ignore */ }
  if (resumeOpen) updateResumeNote();
  if (subtitleOpen) renderSubsMenu();
});
