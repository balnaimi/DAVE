'use strict';

/* ============================================================
   Clean player: plays a stream URL directly through the app proxy
   — no site page, no site scripts, no overlays, no ads.
   ============================================================ */
const t = (key, vars) => (window.daveI18n ? window.daveI18n.t(key, vars) : key);

const params = new URLSearchParams(location.search || '');
const SRC = params.get('src') || '';
const TYPE = params.get('type') || 'file';
const REF = params.get('ref') || '';
const TOKEN = params.get('t') || '';
const TITLE = params.get('title') || '';

const video = document.getElementById('video');
const bar = document.getElementById('bar');
const hint = document.getElementById('hint');
const msg = document.getElementById('msg');
const loading = document.getElementById('loading');
const loadingNote = document.getElementById('loading-note');
const msgTitle = document.getElementById('msg-title');
const msgBody = document.getElementById('msg-body');
const titleEl = document.getElementById('title');

const DIRECT = params.get('direct') === '1';

const proxied = (url) => (DIRECT ? url : `bvmedia://media/?u=${encodeURIComponent(url)}`
  + `&r=${encodeURIComponent(REF)}&t=${encodeURIComponent(TOKEN)}`);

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

// Error card buttons
document.getElementById('msg-retry').addEventListener('click', () => location.reload());
document.getElementById('msg-back').addEventListener('click', () => history.back());
document.getElementById('msg-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(SRC); } catch { /* ignore */ }
  document.getElementById('msg-copy').textContent = t('player.copied');
});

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

  if (TYPE === 'hls') {
    startHls();
  } else if (TYPE === 'dash') {
    showMessage(t('player.dashTitle'), t('player.dashBody'));
  } else {
    // Direct files: try the original URL first (full Range/seek support),
    // and switch to the proxy only if the server rejects it (hotlink protection)
    video.src = SRC;
    video.play().catch(() => { /* needs a user click */ });
  }
}

/* ------------------------------ HLS ------------------------------ */

function startHls() {
  if (!(window.Hls && window.Hls.isSupported())) {
    video.src = proxied(SRC);
    video.play().catch(() => {});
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
  video.play().catch(() => { /* autoplay may be blocked */ });
}

/* ------------------------------ Controls ------------------------------ */

document.getElementById('back').addEventListener('click', () => history.back());

// Reliable play: some files delay metadata so the first play() attempt is wasted
const kickPlay = () => { video.play().catch(() => {}); };
video.addEventListener('loadedmetadata', kickPlay);
video.addEventListener('canplay', kickPlay);

let triedProxy = false;

video.addEventListener('error', () => {
  if (TYPE === 'hls') return; // hls.js handles stream errors

  if (!triedProxy) {
    triedProxy = true;
    video.src = proxied(SRC);
    video.play().catch(() => {});
    return;
  }

  const err = video.error;
  report('VIDEO_ERROR', { code: err && err.code, src: String(video.currentSrc).slice(0, 60), direct: DIRECT });
  const codes = { 1: t('player.code.cancelled'), 2: t('player.code.network'), 3: t('player.code.decode'), 4: t('player.code.format') };
  showMessage(t('player.videoFailTitle'), t('player.videoFailBody'),
    err ? `${codes[err.code] || t('player.code.error')} (${err.code})` : '');
});

document.addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  if (k === ' ' || k === 'k') { e.preventDefault(); if (video.paused) video.play(); else video.pause(); }
  else if (k === 'arrowright') { video.currentTime += 5; }
  else if (k === 'arrowleft') { video.currentTime -= 5; }
  else if (k === 'arrowup') { video.volume = Math.min(1, video.volume + 0.1); }
  else if (k === 'arrowdown') { video.volume = Math.max(0, video.volume - 0.1); }
  else if (k === 'f') { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen(); }
  else if (k === 'm') { video.muted = !video.muted; }
});

let hideTimer = null;
function poke() {
  bar.classList.remove('hidden');
  hint.classList.add('hidden');
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (!video.paused) bar.classList.add('hidden');
  }, 2600);
}
document.addEventListener('mousemove', poke);
document.addEventListener('click', poke);

// Always show the bar while paused
video.addEventListener('pause', () => {
  clearTimeout(hideTimer);
  bar.classList.remove('hidden');
});
video.addEventListener('play', poke);
poke();

init();


window.addEventListener('dave:language', () => {
  try {
    document.title = TITLE ? `${TITLE} — ${t('player.title')}` : t('player.title');
  } catch { /* ignore */ }
});
