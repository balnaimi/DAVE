'use strict';

const api = window.blobVideo;
const t = (key, vars) => (window.daveI18n ? window.daveI18n.t(key, vars) : key);
let currentLang = 'en';

function i18nText(el, key, vars) {
  if (!el) return;
  el.setAttribute('data-i18n', key);
  if (vars) el.setAttribute('data-i18n-vars', JSON.stringify(vars));
  else el.removeAttribute('data-i18n-vars');
  el.textContent = t(key, vars);
}

function i18nTitle(el, key, vars) {
  if (!el) return;
  el.setAttribute('data-i18n-title', key);
  if (vars) el.setAttribute('data-i18n-vars', JSON.stringify(vars));
  else el.removeAttribute('data-i18n-vars');
  el.title = t(key, vars);
}

function applyUiLanguage(lang) {
  currentLang = lang === 'ar' ? 'ar' : 'en';
  if (window.daveI18n) window.daveI18n.setLanguage(currentLang);
  try {
    const code = $('lang-code');
    if (code) code.textContent = currentLang === 'ar' ? 'AR' : 'EN';
    i18nTitle(btnLanguage, currentLang === 'ar' ? 'language.switchToEn' : 'language.switchToAr');
  } catch { /* ignore */ }
  try { applyTitle(activeTab ? activeTab.title : (view && view.getTitle ? view.getTitle() : '')); } catch { applyTitle(''); }
  try {
    const url = currentTabUrl(activeTab);
    if (isPlayerUrl(url)) address.value = t('address.playerLabel');
    else if (isStartUrl(url)) address.value = '';
  } catch { /* ignore */ }
  for (const tab of tabs) {
    if (!tab.view) continue;
    try {
      const r = tab.view.executeJavaScript('window.DAVE_SET_LANG && window.DAVE_SET_LANG(' + JSON.stringify(currentLang) + ')');
      if (r && r.catch) r.catch(() => {});
    } catch { /* ignore */ }
  }
}

/* ------------------------------- UI elements ------------------------------- */

const $ = (id) => document.getElementById(id);
let view = null;
const address = $('address');
const addressForm = $('address-form');
const btnBack = $('btn-back');
const btnForward = $('btn-forward');
const btnReload = $('btn-reload');
const btnHardReload = $('btn-hard-reload');
const btnHome = $('btn-home');
const btnStreams = $('btn-streams');
const btnAdblock = $('btn-adblock');
const btnBookmark = $('btn-bookmark');
const btnRecord = $('btn-record');
const btnSplit = $('btn-split-toggle');
const btnLanguage = $('btn-language');
const formatSelect = $('record-format');
const formatSettings = $('record-format-settings');
const autoStopRec = $('record-auto-stop');
const silenceStopSelect = $('record-silence-stop');
const bookmarksBar = $('bookmarks-bar');
const bookmarksList = $('bookmarks-list');
const adblockCount = $('adblock-count');
const streamCount = $('stream-count');
const btnFolder = $('btn-folder');
const btnSettings = $('btn-settings');
const btnTor = $('btn-tor');
const btnTorDot = $('btn-tor-dot');
const torToggle = $('tor-toggle');
const torDot = $('tor-dot');
const torStatusText = $('tor-status-text');
const torRetry = $('tor-retry');
const torProgress = $('tor-progress');
const torProgressFill = $('tor-progress-fill');
const torGate = $('tor-gate');
const torGateTitle = $('tor-gate-title');
const torGateText = $('tor-gate-text');
const torGateProgress = $('tor-gate-progress');
const torGateProgressFill = $('tor-gate-progress-fill');
const torGateRetry = $('tor-gate-retry');
const torGateOff = $('tor-gate-off');
const streamList = $('stream-list');
const emptyState = $('empty-state');
const btnClear = $('btn-clear');
const segmentCount = $('segment-count');
const pageLoading = $('page-loading');
const loadIndicator = $('load-indicator');
const downloadsPanel = $('downloads');
const dlList = $('dl-list');
const toastWrap = $('toast-wrap');
let currentSettings = null;
const torStateNames = ['off', 'starting', 'connecting', 'connected', 'stopping', 'error'];
let torUi = { enabled: false, state: 'off', progress: 0, errorCode: '', errorDetail: '', seq: -1 };
let torUiSeq = -1;
let torUiKnown = false;
let torGateActive = false;
let torGateResolve = null;

const settingsModal = $('settings-modal');
const historyModal = $('history-modal');
const browseHistoryModal = $('browse-history-modal');
const continueModal = $('continue-modal');
const guideModal = $('guide-modal');
const confirmModal = $('confirm-modal');
const confirmTitle = $('confirm-title');
const confirmMessage = $('confirm-message');
const confirmCancel = $('confirm-cancel');
const confirmAccept = $('confirm-accept');
let confirmOpen = false;
let confirmResolve = null;
let confirmReturnFocus = null;
let continueEntries = [];
let continueReturnFocus = null;
let continueLoadToken = 0;

const tabList = $('tab-list');
const tabNewBtn = $('tab-new');
const STAGE = $('stage');
const START_URL = new URL('start.html', location.href).href;
const SESSION_START = 'dave:start';
const MAX_TABS = 50;
const tabs = [];
let activeTab = null;
let tabSeq = 0;
let sessionSaveTimer = null;
let sessionReady = false;

/* ------------------------------- Helpers ------------------------------- */

function registrable(hostname) {
  const parts = String(hostname || '').toLowerCase().replace(/^www\./, '').split('.');
  if (parts.length <= 2) return parts.join('.');
  return parts.slice(-2).join('.');
}

function hostForUrl(url) {
  try { return new URL(url).hostname.replace(/^www\./i, '').toLowerCase(); } catch { return ''; }
}

function siteKeyForUrl(url) {
  try { return api.siteKey(url) || hostForUrl(url); } catch { return hostForUrl(url); }
}

function sameSite(a, b) {
  try {
    return registrable(new URL(a).hostname) === registrable(new URL(b).hostname);
  } catch { return false; }
}

const formatBytes = (n) => {
  if (!n || n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
};

function toast(message, type = '', options = {}) {
  const el = document.createElement('div');
  const actionable = Boolean(options.actionLabel && typeof options.onAction === 'function');
  el.className = `toast ${type}${actionable ? ' actionable' : ''}`;
  const text = document.createElement('span');
  text.textContent = message;
  el.appendChild(text);
  const remove = () => {
    if (!el.isConnected) return;
    el.style.transition = 'opacity .25s, transform .25s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 260);
  };
  if (actionable) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = options.actionLabel;
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      remove();
      options.onAction();
    });
    el.appendChild(btn);
  }
  toastWrap.appendChild(el);
  const duration = Number(options.duration) > 0 ? Number(options.duration) : 3200;
  setTimeout(remove, duration);
  return el;
}

/* --------------------------- Confirmation dialog --------------------------- */

function setConfirmText(el, key) {
  if (!el) return;
  if (key) {
    el.setAttribute('data-i18n', key);
    el.textContent = t(key);
  } else {
    el.removeAttribute('data-i18n');
    el.textContent = '';
  }
}

/** Shows DAVE's themed confirmation dialog and resolves true only when accepted. */
function confirmAction({ titleKey, messageKey, confirmKey } = {}) {
  return new Promise((resolve) => {
    if (confirmResolve) closeConfirm(false);
    confirmOpen = true;
    confirmResolve = resolve;
    confirmReturnFocus = document.activeElement;
    setConfirmText(confirmTitle, titleKey || 'common.confirm');
    setConfirmText(confirmMessage, messageKey || '');
    setConfirmText(confirmAccept, confirmKey || 'common.delete');
    confirmModal.classList.remove('hidden');
    setTimeout(() => {
      if (confirmResolve) confirmCancel.focus();
    }, 20);
  });
}

function closeConfirm(accepted) {
  if (!confirmResolve) return;
  const resolve = confirmResolve;
  confirmResolve = null;
  confirmOpen = false;
  confirmModal.classList.add('hidden');
  const returnFocus = confirmReturnFocus;
  confirmReturnFocus = null;
  if (returnFocus && returnFocus.isConnected && typeof returnFocus.focus === 'function') {
    try { returnFocus.focus(); } catch { /* ignore */ }
  }
  resolve(accepted === true);
}

confirmCancel.addEventListener('click', () => closeConfirm(false));
confirmAccept.addEventListener('click', () => closeConfirm(true));
confirmModal.addEventListener('click', (e) => {
  if (e.target === confirmModal) closeConfirm(false);
});

/* ------------------------------- Navigation ------------------------------- */

function normalize(input) {
  const text = String(input || '').trim();
  if (!text) return '';
  if (/^(https?|file):\/\//i.test(text)) return text;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#].*)?$/.test(text)) return `https://${text}`;
  return `https://www.google.com/search?q=${encodeURIComponent(text)}`;
}

function navigate(input) {
  if (!view) return;
  // Address bar shows the player label — do not navigate on it
  if (String(input || '').trim().startsWith('🎬')) return;
  const url = normalize(input);
  if (!url) return;
  api.allowNavigation();
  view.loadURL(url).catch(() => toast(t('page.openAddressFailed'), 'err'));
}

addressForm.addEventListener('submit', (e) => {
  e.preventDefault();
  navigate(address.value);
  address.blur();
});

btnBack.addEventListener('click', () => { if (view && view.canGoBack()) { api.allowNavigation(); view.goBack(); } });
btnForward.addEventListener('click', () => { if (view && view.canGoForward()) { api.allowNavigation(); view.goForward(); } });
btnReload.addEventListener('click', () => { if (!view) return; api.allowNavigation(); view.reload(); });
btnHardReload.addEventListener('click', () => {
  if (!view) return;
  api.allowNavigation();
  view.reloadIgnoringCache();
  toast(t('nav.hardReloadToast'));
});
btnHome.addEventListener('click', () => {
  if (!view) return;
  api.allowNavigation();
  view.loadURL(START_URL).catch(() => {});
});

function syncNav() {
  if (!view) {
    btnBack.disabled = true;
    btnForward.disabled = true;
    return;
  }
  try {
    btnBack.disabled = !view.canGoBack();
    btnForward.disabled = !view.canGoForward();
  } catch { /* ignore */ }
}

function setVideoFullscreen(active) {
  document.documentElement.classList.toggle('video-fullscreen', Boolean(active));
}

const isPlayerUrl = (url) => String(url || '').includes('/player.html?');

function scheduleBrowsingRecord(tab) {
  if (!tab) return;
  clearTimeout(tab.historyTimer);
  tab.historyTimer = setTimeout(() => {
    tab.historyTimer = null;
    let url = '';
    let title = '';
    try {
      if (!tab.view) return;
      url = tab.view.getURL();
      title = tab.view.getTitle();
    } catch { return; }
    if (!/^https?:\/\//i.test(url)) return;
    if (isPlayerUrl(url)) return;
    api.addPageHistory({ url, title }).catch(() => {});
  }, 600);
}

function tabIsActive(tab) {
  return Boolean(tab && tab === activeTab);
}

function currentTabUrl(tab) {
  if (!tab) return '';
  if (tab.view) {
    try {
      const url = tab.view.getURL();
      if (url) return url;
    } catch { /* ignore */ }
  }
  return tab.url || '';
}

function isStartUrl(url) {
  return Boolean(url) && url === START_URL;
}

function playerPageKeyFromUrl(url) {
  try {
    if (!isPlayerUrl(url)) return '';
    const page = new URL(url).searchParams.get('page') || '';
    return /^https?:\/\//i.test(page) ? pageKey(page) : '';
  } catch { return ''; }
}

function updateLoadingUi() {
  const loading = Boolean(activeTab && activeTab.loading);
  pageLoading.classList.toggle('hidden', !loading);
  loadIndicator.classList.toggle('hidden', !loading);
}

function attachTabEvents(tab) {
  const wv = tab.view;
  if (!wv || tab.wired) return;
  tab.wired = true;

  wv.addEventListener('dom-ready', () => {
    tab.domReady = true;
    if (tabIsActive(tab)) syncNav();
    try { wv.setZoomFactor(1); } catch { /* ignore */ }
    try {
      const r = wv.executeJavaScript('window.DAVE_SET_LANG && window.DAVE_SET_LANG(' + JSON.stringify(currentLang) + ')');
      if (r && r.catch) r.catch(() => {});
    } catch { /* ignore */ }
    installAntiAdblockBypass(tab);
    scheduleBrowsingRecord(tab);
  });

  wv.addEventListener('enter-html-full-screen', () => {
    if (tabIsActive(tab)) setVideoFullscreen(true);
  });
  wv.addEventListener('leave-html-full-screen', () => {
    if (tabIsActive(tab)) setVideoFullscreen(false);
  });

  wv.addEventListener('did-start-loading', () => {
    tab.loading = true;
    if (tabIsActive(tab)) updateLoadingUi();
  });

  wv.addEventListener('did-stop-loading', () => {
    tab.loading = false;
    if (!tabIsActive(tab)) return;
    updateLoadingUi();
    syncNav();
    scheduleBrowsingRecord(tab);
    installAntiAdblockBypass(tab);
    try {
      if (isPlayerUrl(wv.getURL())) wv.focus();
    } catch { /* ignore */ }
  });

  wv.addEventListener('did-start-navigation', (...a) => {
    const ev = a[0] || {};
    const isInPlace = a[2] ?? ev.isInPlace ?? false;
    const isMain = a[3] ?? ev.isMainFrame ?? true;
    if (isMain) clearTimeout(tab.historyTimer);
    // Do not clear captured links: an ad redirect or fallback page should not lose what we found
    if (tabIsActive(tab) && isMain && !isInPlace) {
      showPast = false;
      setTimeout(() => {
        if (!tabIsActive(tab)) return;
        updateGroupStates();
        updateCounters();
      }, 60);
    }
  });

  wv.addEventListener('did-navigate', (...a) => {
    const url = a[1] || (a[0] && a[0].url) || '';
    tab.url = url || tab.url;
    if (isPlayerUrl(url)) {
      if (!tab.playerPageKey) tab.playerPageKey = playerPageKeyFromUrl(url);
    } else {
      tab.playerPageKey = '';
    }
    if (tabIsActive(tab)) {
      playerPageKey = tab.playerPageKey;
      setVideoFullscreen(false);
      toastWrap.querySelectorAll('.toast.actionable').forEach((node) => node.remove());
      address.value = url === 'about:blank' || isStartUrl(url)
        ? '' : (isPlayerUrl(url) ? t('address.playerLabel') : url);
      address.blur();
      syncNav();
      updateGroupStates();
      updateStar();
      updateLoadingUi();
      updateCleanPlayerCards();
    }
    // Restore this page's links if discovered before (after refresh or back)
    if (url && url !== 'about:blank' && !isPlayerUrl(url)) {
      api.restoreStreams(url).catch(() => {});
    }
    updateTabLabel(tab);
    scheduleSessionSave();
  });

  wv.addEventListener('did-navigate-in-page', (...a) => {
    const url = a[1] || (a[0] && a[0].url) || '';
    const isMain = a[2] ?? (a[0] && a[0].isMainFrame) ?? true;
    if (!isMain) return;
    tab.url = url || tab.url;
    if (isPlayerUrl(url)) {
      if (!tab.playerPageKey) tab.playerPageKey = playerPageKeyFromUrl(url);
    } else {
      tab.playerPageKey = '';
    }
    scheduleBrowsingRecord(tab);
    installAntiAdblockBypass(tab);
    if (tabIsActive(tab)) {
      playerPageKey = tab.playerPageKey;
      address.value = isStartUrl(url) ? '' : (isPlayerUrl(url) ? t('address.playerLabel') : url);
      syncNav();
      updateCleanPlayerCards();
    }
    updateTabLabel(tab);
    scheduleSessionSave();
  });

  wv.addEventListener('page-title-updated', (...a) => {
    tab.title = a[1] || (a[0] && a[0].title) || '';
    if (tabIsActive(tab)) applyTitle(tab.title || '');
    updateTabLabel(tab);
    scheduleBrowsingRecord(tab);
    scheduleSessionSave();
  });

  wv.addEventListener('did-fail-load', (...a) => {
    const code = a[1] ?? (a[0] && a[0].errorCode);
    const desc = a[2] || (a[0] && a[0].errorDescription) || String(code || '');
    if (code === -3) return; // interrupted by another navigation
    if (tabIsActive(tab)) toast(t('page.loadFailed', { desc }), 'err');
  });
}

let appVersion = '';

function applyTitle(pageTitle) {
  const suffix = appVersion ? ` — DAVE ${appVersion}` : ' — DAVE';
  const clean = pageTitle && !['Blob Video', 'Blob Browser', 'DAVE'].includes(pageTitle) ? pageTitle : '';
  document.title = clean ? `${clean}${suffix}` : `DAVE${appVersion ? ` ${appVersion}` : ''}`;
}

/* ------------------------------- Tabs ------------------------------- */

function tabLabelFor(tab) {
  const url = currentTabUrl(tab);
  if (isPlayerUrl(url)) return tab.title || t('tabs.player');
  if (!url || isStartUrl(url)) return t('tabs.new');
  const title = String(tab.title || '').trim();
  if (title && !['DAVE', 'Blob Video', 'Blob Browser'].includes(title)) return title;
  try {
    return new URL(url).hostname.replace(/^www\./i, '') || t('tabs.new');
  } catch { return t('tabs.new'); }
}

function updateTabLabel(tab) {
  if (!tab || !tab.el) return;
  const url = currentTabUrl(tab);
  const label = tabLabelFor(tab);
  if (tab.titleEl) tab.titleEl.textContent = label;
  tab.el.title = isStartUrl(url) ? t('tabs.new') : (tab.title || url);
  tab.el.setAttribute('aria-label', label);
  if (tab.closeBtn) {
    const closeLabel = t('tabs.close');
    tab.closeBtn.title = closeLabel;
    tab.closeBtn.setAttribute('aria-label', closeLabel);
  }
  if (tab.iconUse) {
    let icon = '#i-globe';
    if (isPlayerUrl(url)) icon = '#i-play';
    tab.iconUse.setAttribute('href', icon);
  }
}

function updateTabStripSelection() {
  for (const tab of tabs) {
    if (!tab.el) continue;
    const active = tab === activeTab;
    tab.el.classList.toggle('active', active);
    tab.el.setAttribute('aria-selected', active ? 'true' : 'false');
    tab.el.tabIndex = active ? 0 : -1;
  }
}

function createTabElement(tab) {
  const el = document.createElement('div');
  el.className = 'tab';
  el.dataset.tabId = String(tab.id);
  el.setAttribute('role', 'tab');
  el.setAttribute('aria-selected', 'false');
  el.tabIndex = -1;

  const icon = document.createElement('span');
  icon.className = 'tab-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML = '<svg class="ic"><use href="#i-globe"/></svg>';

  const title = document.createElement('span');
  title.className = 'tab-title';
  title.dir = 'auto';

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'tab-close';
  close.tabIndex = -1;
  close.innerHTML = '<svg class="ic"><use href="#i-close"/></svg>';

  el.append(icon, title, close);
  tab.el = el;
  tab.titleEl = title;
  tab.closeBtn = close;
  tab.iconUse = icon.querySelector('use');

  el.addEventListener('click', (event) => {
    if (event.target && event.target.closest && event.target.closest('.tab-close')) return;
    activateTab(tab);
  });
  el.addEventListener('auxclick', (event) => {
    if (event.button === 1) {
      event.preventDefault();
      closeTab(tab);
    }
  });
  el.addEventListener('keydown', (event) => {
    if (event.target !== el) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      activateTab(tab);
    } else if (event.key === 'Delete') {
      event.preventDefault();
      closeTab(tab);
    }
  });
  close.addEventListener('click', (event) => {
    event.stopPropagation();
    closeTab(tab);
  });

  updateTabLabel(tab);
  return el;
}

function ensureTabView(tab) {
  if (tab.view) return tab.view;
  const wv = document.createElement('webview');
  wv.className = 'tab-view';
  wv.setAttribute('partition', 'persist:blob-video');
  wv.setAttribute('allowpopups', '');
  wv.setAttribute('plugins', '');
  wv.setAttribute('src', tab.url || START_URL);
  tab.view = wv;
  tab.loading = true;
  attachTabEvents(tab);
  STAGE.insertBefore(wv, pageLoading);
  return wv;
}

function syncActiveTabUi() {
  if (!activeTab || !activeTab.view) return;
  view = activeTab.view;
  playerPageKey = activeTab.playerPageKey || '';
  const url = currentTabUrl(activeTab);
  address.value = !url || url === 'about:blank' || isStartUrl(url)
    ? '' : (isPlayerUrl(url) ? t('address.playerLabel') : url);
  applyTitle(activeTab.title || '');
  syncNav();
  updateStar();
  updateGroupStates();
  updateCounters();
  updateLoadingUi();
  updateTabStripSelection();
  updateCleanPlayerCards();
}

function activateTab(tab, { focusView = true } = {}) {
  if (!tab || !tabs.includes(tab)) return;
  if (refreshPending && refreshPending.tabId && refreshPending.tabId !== tab.id) {
    cancelLinkRefresh();
  }
  if (activeTab === tab && tab.view) {
    syncActiveTabUi();
    if (focusView) { try { tab.view.focus(); } catch { /* ignore */ } }
    return;
  }
  if (activeTab && activeTab.view && activeTab.view !== tab.view) {
    if (document.documentElement.classList.contains('video-fullscreen')) {
      try {
        activeTab.view.executeJavaScript('document.fullscreenElement && document.exitFullscreen()').catch(() => {});
      } catch { /* ignore */ }
    }
    activeTab.view.classList.remove('active');
    if (activeTab.view.id === 'view') activeTab.view.removeAttribute('id');
  }
  activeTab = tab;
  if (!tab.view) ensureTabView(tab);
  view = tab.view;
  view.id = 'view';
  view.classList.add('active');
  playerPageKey = tab.playerPageKey || '';
  setVideoFullscreen(false);
  toastWrap.querySelectorAll('.toast.actionable').forEach((node) => node.remove());
  syncActiveTabUi();
  if (focusView) {
    try { view.focus(); } catch { /* ignore */ }
  }
  if (tab.el) {
    try { tab.el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch { /* ignore */ }
  }
  updateTabStripSelection();
  scheduleSessionSave();
}

function addTab(url, { activate = true, title = '', after = activeTab, focusAddress = false } = {}) {
  if (tabs.length >= MAX_TABS) {
    toast(t('tabs.limit'), 'err');
    return null;
  }
  const resolved = url === SESSION_START ? START_URL : String(url || START_URL);
  if (resolved !== START_URL && !/^https?:\/\//i.test(resolved)) return null;
  const tab = {
    id: ++tabSeq,
    url: resolved,
    title: resolved === START_URL ? '' : String(title || ''),
    view: null,
    el: null,
    titleEl: null,
    closeBtn: null,
    iconUse: null,
    loading: false,
    historyTimer: null,
    playerPageKey: '',
    wired: false,
    domReady: false,
  };
  const el = createTabElement(tab);
  const at = after && tabs.includes(after) ? tabs.indexOf(after) + 1 : tabs.length;
  if (after && after.el) tabList.insertBefore(el, after.el.nextSibling);
  else tabList.appendChild(el);
  tabs.splice(at, 0, tab);
  updateTabStripSelection();
  if (activate) {
    activateTab(tab, { focusView: !focusAddress });
    if (focusAddress) {
      address.focus();
      address.select();
    }
  }
  scheduleSessionSave();
  return tab;
}

function openNewTab(url = START_URL, { focusAddress = false } = {}) {
  return addTab(url, { activate: true, focusAddress });
}

async function closeWindowWithoutTabs() {
  clearTimeout(sessionSaveTimer);
  sessionSaveTimer = null;
  try { await api.saveTabs({ tabs: [], active: 0 }); } catch { /* ignore */ }
  try { await api.closeWindow(); } catch { /* ignore */ }
}

async function closeTab(tab) {
  if (!tab || !tabs.includes(tab)) return;
  if (refreshPending && refreshPending.tabId === tab.id) cancelLinkRefresh();
  clearTimeout(tab.historyTimer);
  if (tab === recTargetTab) {
    if (recording) {
      recording = false;
      stopRecordTimers();
      setRecordButton(false);
      toast(t('record.tabClosed'), 'err');
    }
    recTargetTab = null;
    recTargetView = null;
  }
  const index = tabs.indexOf(tab);
  const wasActive = tab === activeTab;
  const next = wasActive && tabs.length > 1 ? (tabs[index + 1] || tabs[index - 1] || null) : null;

  if (tab.view) {
    try { tab.view.classList.remove('active'); } catch { /* ignore */ }
    try { if (tab.view.id === 'view') tab.view.removeAttribute('id'); } catch { /* ignore */ }
    try { tab.view.remove(); } catch { /* ignore */ }
    tab.view = null;
  }
  if (tab.el) tab.el.remove();
  tabs.splice(index, 1);

  if (wasActive) {
    activeTab = null;
    view = null;
    if (next) {
      activateTab(next);
    } else {
      await closeWindowWithoutTabs();
      return;
    }
  }
  updateTabStripSelection();
  if (!tabs.length) {
    await closeWindowWithoutTabs();
    return;
  }
  scheduleSessionSave();
}

function cycleTab(delta) {
  if (tabs.length < 2) return;
  let index = tabs.indexOf(activeTab);
  if (index < 0) index = 0;
  const next = tabs[(index + delta + tabs.length) % tabs.length];
  if (next) activateTab(next);
}

function selectTab(index, allowLast = false) {
  if (!tabs.length || !Number.isFinite(index) || index < 0) return;
  if (index >= tabs.length) {
    if (!allowLast) return;
    index = tabs.length - 1;
  }
  const tab = tabs[index];
  if (tab) activateTab(tab);
}

function sessionRecordForTab(tab) {
  const url = currentTabUrl(tab);
  if (isPlayerUrl(url)) {
    try {
      const page = new URL(url).searchParams.get('page') || '';
      if (/^https?:\/\//i.test(page)) return { url: page, title: '' };
    } catch { /* ignore */ }
    return { url: SESSION_START, title: '' };
  }
  if (!url || isStartUrl(url)) return { url: SESSION_START, title: '' };
  if (/^https?:\/\//i.test(url)) return { url, title: String(tab.title || '').slice(0, 300) };
  return { url: SESSION_START, title: '' };
}

function sessionPayload() {
  const active = activeTab ? tabs.indexOf(activeTab) : 0;
  return {
    tabs: tabs.map(sessionRecordForTab),
    active: active < 0 ? 0 : active,
  };
}

function saveSessionNow() {
  if (!sessionReady) return;
  try { api.saveTabs(sessionPayload()).catch(() => {}); } catch { /* ignore */ }
}

function scheduleSessionSave() {
  if (!sessionReady) return;
  clearTimeout(sessionSaveTimer);
  sessionSaveTimer = setTimeout(() => {
    sessionSaveTimer = null;
    saveSessionNow();
  }, 250);
}

async function restoreTabs() {
  sessionReady = false;
  let saved = null;
  try { saved = await api.loadTabs(); } catch { /* first run */ }
  const records = saved && Array.isArray(saved.tabs) ? saved.tabs.slice(0, MAX_TABS) : [];
  for (const record of records) {
    if (!record || typeof record.url !== 'string') continue;
    const url = record.url === SESSION_START ? START_URL : record.url;
    if (url !== START_URL && !/^https?:\/\//i.test(url)) continue;
    addTab(url, { activate: false, after: null, title: record.title || '' });
  }
  if (!tabs.length) {
    addTab(START_URL, { activate: false, after: null });
    sessionReady = true;
    if (tabs[0]) activateTab(tabs[0], { focusView: false });
    return;
  }
  let activeIndex = Number(saved && saved.active);
  if (!Number.isFinite(activeIndex) || activeIndex < 0) activeIndex = 0;
  activeIndex = Math.floor(activeIndex);
  if (activeIndex >= tabs.length) activeIndex = tabs.length - 1;
  sessionReady = true;
  activateTab(tabs[activeIndex], { focusView: false });
}

tabNewBtn.addEventListener('click', () => {
  openNewTab(START_URL, { focusAddress: true });
});

api.onTabCommand((command) => {
  if (!command || confirmOpen) return;
  if (document.querySelector('.modal:not(.hidden)')) return;
  switch (command.action) {
    case 'new':
      openNewTab(START_URL, { focusAddress: true });
      break;
    case 'close':
      if (activeTab) closeTab(activeTab);
      break;
    case 'next':
      cycleTab(1);
      break;
    case 'prev':
      cycleTab(-1);
      break;
    case 'select':
      selectTab(Number(command.index), Boolean(command.last));
      break;
    case 'open':
      if (/^https?:\/\//i.test(String(command.url || ''))) {
        openNewTab(String(command.url), { focusAddress: false });
      }
      break;
    default:
      break;
  }
});

window.addEventListener('beforeunload', () => {
  if (!sessionReady) return;
  try { api.saveTabsSync(sessionPayload()); } catch { /* ignore */ }
});

window.addEventListener('dave:language', () => {
  for (const tab of tabs) updateTabLabel(tab);
});

/* ------------------------------- Links ------------------------------- */

const streams = new Map();       // id -> stream (including hidden variants)
const groups = new Map();        // pageKey -> group
const notifiedPages = new Set(); // pages that already showed the ready toast
const autoOpenedPages = new Set(); // pages already opened automatically in this session
const autoCleanTimers = new Map(); // pageKey -> pending auto-open timer
const formatQueue = [];
let activeFormatJobs = 0;
const MAX_GROUPS = 8;
let showPast = false;        // previous page links hidden by default
let playerPageKey = '';      // page the player was opened from
let playerToken = '';
let refreshPending = null;   // waiting for a fresh link after Retry in the player

// Pages are grouped by their full address so different media pages that share a
// pathname (but differ by query) stay separate. Tracking parameters are ignored.
const TRACKING_PARAMS = new Set([
  'fbclid', 'gclid', 'dclid', 'yclid', 'msclkid', 'mc_cid', 'mc_eid',
  'igshid', 'si', 'feature', '_ga', '_gl',
]);
function pageKey(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    for (const key of [...u.searchParams.keys()]) {
      if (/^utm_/i.test(key) || TRACKING_PARAMS.has(key.toLowerCase())) u.searchParams.delete(key);
    }
    u.searchParams.sort();
    return `${u.origin}${u.pathname}${u.search}`;
  } catch { return String(url || 'unknown'); }
}

function currentPageKey() {
  try {
    const url = view.getURL();
    if (isPlayerUrl(url) && playerPageKey) return playerPageKey;
    return pageKey(url);
  } catch { return ''; }
}

function activeCleanPlayerStreamId() {
  if (!view) return '';
  let raw = '';
  try { raw = view.getURL(); } catch { return ''; }
  if (!isPlayerUrl(raw)) return '';
  let params;
  try { params = new URL(raw).searchParams; } catch { return ''; }
  const sid = params.get('sid') || '';
  if (sid) {
    const chosen = streams.get(sid);
    if (chosen && !chosen.hidden) return sid;
  }
  // Older player URLs and Continue watching have no sid. Match the media URL
  // against ordinary cards and against a page card's playable formats.
  const src = params.get('src') || '';
  if (!src) return '';
  const page = params.get('page') || '';
  let pageMatch = '';
  for (const [id, stream] of streams) {
    if (!stream || stream.hidden) continue;
    if (stream.url === src) return id;
    if (stream.kind !== 'page') continue;
    const formats = stream.pageFormats || {};
    const urls = Array.isArray(formats.formats) ? formats.formats.map((f) => f && f.url) : [];
    if (formats.direct === src || urls.includes(src)) {
      if (!pageMatch || stream.url === page) pageMatch = id;
    }
  }
  return pageMatch;
}

/** Reflects the active clean player on its card, so Watch clean is not pressed twice. */
function updateCleanPlayerCards() {
  if (!streamList) return;
  const activeId = activeCleanPlayerStreamId();
  for (const card of streamList.querySelectorAll('.card')) {
    const watch = card.querySelector('.btn.watch');
    if (!watch) continue;
    const isActive = Boolean(activeId) && card.dataset.id === activeId;
    card.classList.toggle('clean-active', isActive);
    watch.classList.toggle('clean-active', isActive);
    watch.disabled = isActive;
    const label = watch.querySelector('span');
    const icon = watch.querySelector('use');
    if (isActive) {
      if (label) i18nText(label, 'card.watchingClean');
      if (icon) icon.setAttribute('href', '#i-check');
      i18nTitle(watch, 'card.watchingTitle');
    } else {
      if (label) i18nText(label, 'card.watchClean');
      if (icon) icon.setAttribute('href', '#i-play');
      i18nTitle(watch, 'card.watchTitle');
    }
  }
}

function timeAgo(ts) {
  const mins = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (mins < 1) return t('time.now');
  if (mins < 60) return t('time.minutes', { n: mins });
  const hours = Math.round(mins / 60);
  if (hours < 24) return t('time.hours', { n: hours });
  return t('time.days', { n: Math.round(hours / 24) });
}

function groupTitleFor(stream) {
  const title = String(stream.pageTitle || '').replace(/\s+/g, ' ').trim();
  if (title) return title.length > 46 ? `${title.slice(0, 46)}…` : title;
  try {
    const u = new URL(stream.pageUrl);
    const tail = u.pathname.split('/').filter(Boolean).pop();
    return tail || u.hostname || t('sidebar.page');
  } catch { return stream.host || t('sidebar.linksFallback'); }
}

// The sidebar is always visible — no open/close
function openDrawer() {}
function closeDrawer() {}

// Toolbar button scrolls the links list to the top
btnStreams.addEventListener('click', () => {
  try { streamList.scrollTo({ top: 0, behavior: 'smooth' }); } catch { /* ignore */ }
});

/* ------------------------------ Groups ------------------------------ */

function createGroup(key, stream) {
  const el = document.createElement('section');
  el.className = 'group';
  el.dataset.key = key;

  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'group-head';

  const dot = document.createElement('span');
  dot.className = 'group-dot';

  const titleEl = document.createElement('span');
  titleEl.className = 'group-title';
  titleEl.textContent = groupTitleFor(stream);
  titleEl.title = stream.pageUrl || '';

  const countEl = document.createElement('span');
  countEl.className = 'group-count';
  countEl.textContent = '0';

  const clear = document.createElement('span');
  clear.className = 'group-clear';
  clear.textContent = '×';
  clear.title = t('sidebar.clearPageTitle');

  head.append(dot, titleEl, countEl, clear);

  const meta = document.createElement('div');
  meta.className = 'group-meta';
  meta.textContent = timeAgo(stream.at);

  const body = document.createElement('div');
  body.className = 'group-body';

  el.append(head, meta, body);

  head.addEventListener('click', (e) => {
    if (e.target === clear) return;
    el.classList.toggle('collapsed');
  });

  clear.addEventListener('click', (e) => {
    e.stopPropagation();
    clearGroup(key);
  });

  streamList.appendChild(el);

  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'group-more hidden';
  more.setAttribute('aria-expanded', 'false');
  body.appendChild(more);

  const g = {
    el, body, titleEl, countEl, metaEl: meta, more,
    ids: new Set(), lastAt: stream.at, pageUrl: stream.pageUrl, pageTitle: stream.pageTitle, wasCurrent: null,
  };
  more.addEventListener('click', () => {
    el.classList.toggle('show-older');
    updateGroupMore(g);
  });
  groups.set(key, g);
  return g;
}

function ensureGroup(stream) {
  const key = pageKey(stream.pageUrl || '');
  return groups.get(key) || createGroup(key, stream);
}

function sortGroups() {
  const ordered = [...groups.values()].sort((a, b) => {
    if (a.wasCurrent !== b.wasCurrent) return a.wasCurrent ? -1 : 1;
    return b.lastAt - a.lastAt;
  });
  for (const g of ordered) streamList.appendChild(g.el);
}

function updateGroupMeta(g) {
  if (!g || !g.metaEl) return;
  if (g.wasCurrent) {
    i18nText(g.metaEl, 'sidebar.thisPage');
  } else {
    g.metaEl.removeAttribute('data-i18n');
    g.metaEl.removeAttribute('data-i18n-vars');
    g.metaEl.textContent = timeAgo(g.lastAt);
  }
}

function updateGroupStates() {
  const key = currentPageKey();
  for (const [k, g] of groups) {
    const isCurrent = k === key;
    if (isCurrent === g.wasCurrent) continue;
    g.wasCurrent = isCurrent;
    g.el.classList.toggle('current', isCurrent);
    g.el.classList.toggle('past', !isCurrent);
    // Current page group is always open, past ones collapsed
    g.el.classList.toggle('collapsed', !isCurrent);
    updateGroupMeta(g);
  }
  sortGroups();
}

function refreshGroupHead(g) {
  g.countEl.textContent = String(g.ids.size);
  updateGroupMeta(g);
}

function updateGroupMore(g) {
  if (!g || !g.more) return;
  const cards = [...g.body.querySelectorAll(':scope > .card')];
  const older = Math.max(0, cards.length - 1);
  g.more.classList.toggle('hidden', older === 0);
  if (!older) {
    g.el.classList.remove('show-older');
    g.more.setAttribute('aria-expanded', 'false');
    return;
  }
  const expanded = g.el.classList.contains('show-older');
  i18nText(g.more, expanded ? 'sidebar.hideEarlierLinks' : 'sidebar.earlierLinks', expanded ? undefined : { count: older });
  g.more.setAttribute('aria-expanded', expanded ? 'true' : 'false');
}

function refreshGroupCards(g) {
  if (!g) return;
  const cards = [...g.body.querySelectorAll(':scope > .card')];
  cards.sort((a, b) => {
    const sa = streams.get(a.dataset.id);
    const sb = streams.get(b.dataset.id);
    return ((sb && sb.at) || 0) - ((sa && sa.at) || 0);
  });
  for (const card of cards) g.body.insertBefore(card, g.more);
  cards.forEach((card, index) => {
    const latest = index === 0;
    card.classList.toggle('latest', latest);
    card.classList.toggle('older', !latest);
    const badge = card.querySelector('.card-latest');
    if (badge) badge.classList.toggle('hidden', !latest || cards.length < 2);
  });
  updateGroupMore(g);
}

function pruneGroups() {
  if (groups.size <= MAX_GROUPS) return;
  const victims = [...groups.entries()]
    .filter(([, g]) => !g.wasCurrent)
    .sort((a, b) => a[1].lastAt - b[1].lastAt);
  while (groups.size > MAX_GROUPS && victims.length) {
    const [key, g] = victims.shift();
    removeGroup(key, g);
  }
}

function removeGroup(key, g, notify = true) {
  const ids = [...g.ids];
  for (const id of ids) streams.delete(id);
  g.el.remove();
  groups.delete(key);
  forgetPageState(key);
  if (notify && ids.length) api.removeStreams(ids).catch(() => {});
  updateCounters();
}

function clearGroup(key) {
  const g = groups.get(key);
  if (g) removeGroup(key, g);
}

function removeCardFor(id) {
  const card = streamList.querySelector(`.card[data-id="${id}"]`);
  if (!card) return;
  const section = card.closest('.group');
  card.remove();
  if (!section) return;
  const g = groups.get(section.dataset.key);
  if (!g) return;
  g.ids.delete(id);
  refreshGroupHead(g);
  if (g.ids.size === 0) {
    const key = section.dataset.key;
    section.remove();
    groups.delete(key);
    forgetPageState(key);
  } else {
    refreshGroupCards(g);
  }
  updateCounters();
}

/* ------------------------------ Counters ------------------------------ */

function visibleCount() {
  const g = groups.get(currentPageKey());
  if (!g) return 0;
  let n = 0;
  for (const id of g.ids) {
    const s = streams.get(id);
    if (s && !s.hidden) n += 1;
  }
  return n;
}

function pastGroupsCount() {
  const current = currentPageKey();
  let n = 0;
  for (const [key, g] of groups) if (key !== current && g.ids.size) n += 1;
  return n;
}

function updatePastToggle() {
  const toggle = $('past-toggle');
  const countEl = $('past-count');
  const n = pastGroupsCount();
  toggle.classList.toggle('hidden', n === 0);
  toggle.classList.toggle('active', showPast && n > 0);
  i18nText(toggle.querySelector('span'), showPast ? 'sidebar.hidePrevious' : 'sidebar.previous');
  countEl.textContent = String(n);
  streamList.classList.toggle('show-past', showPast);
}

function updateCounters() {
  const n = visibleCount();
  streamCount.textContent = String(n);
  btnStreams.classList.toggle('has-streams', n > 0);
  emptyState.classList.toggle('hidden', n > 0);
  updatePastToggle();
}

function clearAllStreams() {
  notifiedPages.clear();
  autoOpenedPages.clear();
  clearAutoCleanTimers();
  toastWrap.querySelectorAll('.toast.ok.actionable').forEach((node) => node.remove());
  showPast = false;
  streams.clear();
  groups.clear();
  streamList.innerHTML = '';
  updateCounters();
  i18nText(segmentCount, 'sidebar.noStream');
  api.clearStreams();
}

$('past-toggle').addEventListener('click', () => {
  showPast = !showPast;
  updatePastToggle();
});

btnClear.addEventListener('click', () => {
  clearAllStreams();
  toast(t('sidebar.cleared'));
});

/* ------------------------------ Clean player ------------------------------ */

function openPlayer(stream, options = {}) {
  if (!options.fromRefresh) cancelLinkRefresh();
  if (!view || !activeTab) return;
  const page = options.page || stream.pageUrl || currentTabUrl(activeTab) || '';
  playerPageKey = pageKey(page);
  activeTab.playerPageKey = playerPageKey;
  closeDrawer();
  const url = new URL('player.html', location.href);
  url.searchParams.set('src', stream.url);
  url.searchParams.set('type', stream.kind);
  url.searchParams.set('ref', stream.frameUrl || stream.pageUrl || view.getURL() || '');
  url.searchParams.set('page', page);
  url.searchParams.set('title', options.title || stream.pageTitle || (() => { try { return view.getTitle() || ''; } catch { return ''; } })());
  // Lets the sidebar mark the card whose video is already open in the clean player.
  if (stream.id) url.searchParams.set('sid', String(stream.id));
  url.searchParams.set('t', playerToken);
  if (options.key) url.searchParams.set('key', options.key);
  if (options.resume) url.searchParams.set('resume', '1');
  api.allowNavigation();
  view.loadURL(url.href).catch(() => toast(t('card.playerOpenFailed'), 'err'));
}

/** Resolves the selected page-level quality to a directly playable URL */
function pagePlaybackSource(stream, formatId) {
  const pageFormats = stream.pageFormats || {};
  const formats = Array.isArray(pageFormats.formats) ? pageFormats.formats : [];
  let chosen = formatId ? formats.find((f) => String(f.id) === String(formatId)) : null;
  if (!chosen || !chosen.url) chosen = formats.find((f) => f.url) || null;
  if (!chosen) {
    if (!pageFormats.direct) return null;
    const protocol = String(pageFormats.protocol || '').toLowerCase();
    let kind = 'file';
    if (/\.m3u8(\?|#|$)/i.test(pageFormats.direct) || protocol.includes('m3u8')) kind = 'hls';
    else if (/\.mpd(\?|#|$)/i.test(pageFormats.direct) || protocol.includes('dash')) kind = 'dash';
    return { url: pageFormats.direct, kind };
  }
  const protocol = String(chosen.protocol || '').toLowerCase();
  let kind = 'file';
  if (protocol.includes('m3u8') || /\.m3u8(\?|#|$)/i.test(chosen.url)) kind = 'hls';
  else if (protocol.includes('dash') || /\.mpd(\?|#|$)/i.test(chosen.url)) kind = 'dash';
  return { url: chosen.url, kind };
}

function openPagePlayer(stream, formatId, options = {}) {
  const source = pagePlaybackSource(stream, formatId);
  if (!source) {
    toast(t('card.noPlayable'), 'err');
    return;
  }
  openPlayer({ ...stream, url: source.url, kind: source.kind }, options);
}

/* ------------------------------ Clean watching ------------------------------ */

function isWatchableStream(stream) {
  if (!stream || stream.hidden) return false;
  if (stream.kind === 'hls' || stream.kind === 'dash' || stream.kind === 'page') return true;
  if (stream.kind !== 'file') return false;
  if (/^video\//i.test(stream.contentType || '')) return true;
  return /\.(mp4|m4v|webm|mov|mkv)(\?|#|$)/i.test(stream.url || '');
}

function rankWatchableStream(stream) {
  if (stream.kind === 'hls') return stream.variants ? 0 : 1;
  if (stream.kind === 'dash') return 2;
  if (stream.kind === 'page') return 3;
  return 4;
}

function bestCleanStreamForCurrentPage() {
  const group = groups.get(currentPageKey());
  if (!group) return null;
  const candidates = [];
  for (const id of group.ids) {
    const stream = streams.get(id);
    if (isWatchableStream(stream)) candidates.push(stream);
  }
  candidates.sort((a, b) => rankWatchableStream(a) - rankWatchableStream(b) || (b.at || 0) - (a.at || 0));
  return candidates[0] || null;
}

function bestFreshCleanStream(startedAt) {
  const group = groups.get(currentPageKey());
  if (!group) return null;
  const candidates = [];
  for (const id of group.ids) {
    const stream = streams.get(id);
    if (!isWatchableStream(stream)) continue;
    if (Number(stream.at) < startedAt) continue;
    candidates.push(stream);
  }
  candidates.sort((a, b) => rankWatchableStream(a) - rankWatchableStream(b) || (b.at || 0) - (a.at || 0));
  return candidates[0] || null;
}

function openBestCleanStream() {
  try {
    if (isPlayerUrl(view.getURL())) return false;
  } catch { /* ignore */ }
  const best = bestCleanStreamForCurrentPage();
  if (!best) return false;
  if (best.kind === 'page') openPagePlayer(best);
  else openPlayer(best);
  return true;
}

/* --------------------------- Smart link refresh --------------------------- */

function cancelLinkRefresh() {
  if (!refreshPending) return;
  clearTimeout(refreshPending.timer);
  clearTimeout(refreshPending.hintTimer);
  clearTimeout(refreshPending.openTimer);
  refreshPending = null;
}

function finishLinkRefresh(stream) {
  const pending = refreshPending;
  if (!pending) return;
  if (pending.tabId && (!activeTab || activeTab.id !== pending.tabId)) {
    cancelLinkRefresh();
    return;
  }
  clearTimeout(pending.timer);
  clearTimeout(pending.hintTimer);
  clearTimeout(pending.openTimer);
  refreshPending = null;
  const options = {
    key: pending.key,
    resume: true,
    title: pending.title || '',
    fromRefresh: true,
  };
  if (stream.kind === 'page') openPagePlayer(stream, undefined, options);
  else openPlayer(stream, options);
}

function scheduleRefreshOpen() {
  const pending = refreshPending;
  if (!pending || pending.openTimer) return;
  if (pending.tabId && (!activeTab || activeTab.id !== pending.tabId)) {
    cancelLinkRefresh();
    return;
  }
  pending.openTimer = setTimeout(() => {
    if (refreshPending !== pending) return;
    pending.openTimer = null;
    try { if (isPlayerUrl(view.getURL())) return; } catch { return; }
    if (currentPageKey() !== pending.pageKey) return;
    const best = bestFreshCleanStream(pending.startedAt);
    if (!best) return;
    finishLinkRefresh(best);
  }, 1500);
}

function beginLinkRefresh(payload) {
  const page = String((payload && payload.page) || '');
  if (!/^https?:\/\//i.test(page)) {
    toast(t('player.refreshNotFound'), 'err', { duration: 8000 });
    return;
  }
  if (!activeTab) return;
  cancelLinkRefresh();
  const startedAt = Date.now();
  const pending = {
    page,
    pageKey: pageKey(page),
    key: String((payload && payload.key) || ''),
    title: String((payload && payload.title) || ''),
    src: String((payload && payload.src) || ''),
    tabId: activeTab.id,
    startedAt,
    timer: null,
    hintTimer: null,
    openTimer: null,
  };
  refreshPending = pending;
  pending.timer = setTimeout(() => {
    if (refreshPending !== pending) return;
    cancelLinkRefresh();
    if (currentPageKey() === pending.pageKey) {
      toast(t('player.refreshNotFound'), 'err', { duration: 8000 });
    }
  }, 90000);
  toast(t('player.refreshSearching'), '', { duration: 8000 });
  pending.hintTimer = setTimeout(() => {
    if (refreshPending !== pending) return;
    try { if (isPlayerUrl(view.getURL())) return; } catch { /* ignore */ }
    toast(t('player.refreshPlayHint'), '', { duration: 10000 });
  }, 9000);
  navigate(page);
}

api.onPlayerRefresh((payload) => beginLinkRefresh(payload));

function currentSiteKey() {
  try {
    const raw = view.getURL();
    const target = isPlayerUrl(raw) && playerPageKey ? playerPageKey : raw;
    if (!/^https?:/i.test(target)) return '';
    return siteKeyForUrl(target);
  } catch { return ''; }
}

function clearAutoCleanTimers() {
  for (const timer of autoCleanTimers.values()) clearTimeout(timer);
  autoCleanTimers.clear();
}

/** Drops per-page auto-clean state when that page's cards are removed */
function forgetPageState(key) {
  if (!key) return;
  notifiedPages.delete(key);
  autoOpenedPages.delete(key);
  const timer = autoCleanTimers.get(key);
  if (timer) clearTimeout(timer);
  autoCleanTimers.delete(key);
}

/**
 * Schedules the automatic switch to the clean player for the current page.
 * The short delay lets HLS variant cards settle and avoids opening a stream
 * that the player immediately hides again.
 */
function scheduleAutoClean(key) {
  if (!currentSettings || currentSettings.autoCleanPlayer !== true) return false;
  if (refreshPending && refreshPending.pageKey === key) return false;
  if (!key || autoOpenedPages.has(key)) return false;
  try {
    if (isPlayerUrl(view.getURL())) return false;
  } catch { /* ignore */ }
  const group = groups.get(key);
  if (!group) return false;
  const site = siteKeyForUrl(group.pageUrl || '');
  if (!site) return false;
  const excluded = Array.isArray(currentSettings.autoCleanExcluded) ? currentSettings.autoCleanExcluded : [];
  if (excluded.includes(site)) return false;
  if (!bestCleanStreamForCurrentPage()) return false;

  // Keep an existing countdown; later variant or duplicate requests must not
  // postpone automatic opening indefinitely.
  if (autoCleanTimers.has(key)) return true;
  const timer = setTimeout(() => {
    autoCleanTimers.delete(key);
    if (!currentSettings || currentSettings.autoCleanPlayer !== true) return;
    if (currentPageKey() !== key) return;
    try { if (isPlayerUrl(view.getURL())) return; } catch { return; }
    if (autoOpenedPages.has(key)) return;
    const excludedNow = Array.isArray(currentSettings.autoCleanExcluded) ? currentSettings.autoCleanExcluded : [];
    if (excludedNow.includes(site)) return;
    const best = bestCleanStreamForCurrentPage();
    if (!best) return;
    autoOpenedPages.add(key);
    if (best.kind === 'page') openPagePlayer(best);
    else openPlayer(best);
  }, 1500);
  autoCleanTimers.set(key, timer);
  return true;
}

/** Shows the ready-to-watch call to action, or schedules automatic clean opening */
function notifyCleanReady(stream) {
  if (!isWatchableStream(stream)) return;
  try { if (isPlayerUrl(view.getURL())) return; } catch { /* ignore */ }
  const key = pageKey(stream.pageUrl || '');
  if (refreshPending && refreshPending.pageKey === key) {
    if (Number(stream.at) >= refreshPending.startedAt) scheduleRefreshOpen();
    return;
  }
  const group = groups.get(key);
  if (!group || group.el.dataset.key !== currentPageKey()) return;
  const autoScheduled = scheduleAutoClean(key);
  if (!autoScheduled && !notifiedPages.has(key)) {
    notifiedPages.add(key);
    toast(t('card.found'), 'ok', {
      actionLabel: t('card.watchClean'),
      onAction: () => { if (currentPageKey() === key) openBestCleanStream(); },
      duration: 8000,
    });
  }
}

/* ------------------------------ Cards ------------------------------ */

function makeCard(stream) {
  const card = document.createElement('div');
  card.className = 'card';
  card.dataset.id = stream.id;

  const top = document.createElement('div');
  top.className = 'card-top';

  const badge = document.createElement('span');
  badge.className = `badge ${stream.kind === 'page' ? 'video' : stream.kind}`;
  if (stream.kind === 'hls') badge.textContent = 'HLS';
  else if (stream.kind === 'dash') badge.textContent = 'DASH';
  else if (stream.kind === 'page') i18nText(badge, 'card.video');
  else i18nText(badge, 'card.file');

  const latest = document.createElement('span');
  latest.className = 'card-latest hidden';
  i18nText(latest, 'card.latest');

  const host = document.createElement('span');
  host.className = 'card-host';
  const hostText = stream.hostLabel || stream.host;
  if (hostText) {
    host.textContent = hostText;
    host.title = stream.host || '';
  } else {
    i18nText(host, 'card.hostFallback');
  }

  const variants = document.createElement('span');
  variants.className = 'card-variants';
  variants.style.display = 'none';

  const size = document.createElement('span');
  size.className = 'card-size';
  size.textContent = stream.kind === 'file' ? formatBytes(stream.size) : '';

  top.append(badge, latest, host, variants, size);

  const url = document.createElement('div');
  url.className = 'card-url';
  url.textContent = stream.url;
  url.title = stream.url;

  const actions = document.createElement('div');
  actions.className = 'card-actions';

  const quality = document.createElement('select');
  quality.className = 'quality';
  const bestOpt = document.createElement('option');
  bestOpt.value = '';
  i18nText(bestOpt, 'card.best');
  quality.appendChild(bestOpt);

  const dlBtn = document.createElement('button');
  dlBtn.className = 'btn';
  i18nText(dlBtn, 'card.download');

  const watchBtn = document.createElement('button');
  watchBtn.className = 'btn primary watch';
  watchBtn.innerHTML = '<svg class="ic" aria-hidden="true"><use href="#i-play"/></svg>';
  const watchLabel = document.createElement('span');
  i18nText(watchLabel, 'card.watchClean');
  watchBtn.appendChild(watchLabel);
  i18nTitle(watchBtn, 'card.watchTitle');
  watchBtn.addEventListener('click', () => {
    if (stream.kind === 'page') openPagePlayer(stream, quality.value);
    else openPlayer(stream);
  });

  const copyBtn = document.createElement('button');
  copyBtn.className = 'btn';
  i18nText(copyBtn, 'card.copy');
  i18nTitle(copyBtn, 'card.copyTitle');

  actions.append(quality, watchBtn, dlBtn, copyBtn);
  card.append(top, url, actions);

  dlBtn.addEventListener('click', async () => {
    dlBtn.disabled = true;
    dlBtn.textContent = t('card.starting');
    const res = await api.download({
      url: stream.url,
      formatId: quality.value || undefined,
      pageUrl: stream.pageUrl || view.getURL(),
      referer: stream.frameUrl || stream.pageUrl || '',
      title: stream.pageTitle || (() => { try { return view.getTitle(); } catch { return ''; } })(),
      kind: stream.kind,
    });
    dlBtn.disabled = false;
    dlBtn.textContent = t('card.download');
    if (!res.ok) {
      toast(t('card.startFailed', { error: res.error }), 'err');
      return;
    }
    showToastOnce();
  });

  copyBtn.addEventListener('click', async () => {
    const done = () => {
      copyBtn.textContent = t('card.copied');
      setTimeout(() => { copyBtn.textContent = t('card.copy'); }, 1200);
    };
    try {
      await navigator.clipboard.writeText(stream.url);
      done();
    } catch {
      const ta = document.createElement('textarea');
      ta.value = stream.url;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(); } catch { toast(t('card.copyFailed'), 'err'); }
      ta.remove();
    }
  });

  if (stream.kind === 'page') {
    const pageFormats = (stream.pageFormats && stream.pageFormats.formats) || [];
    fillFormats(quality, pageFormats);
    if (pageFormats.length) setVariantsChip(card, pageFormats.length);
  } else if (stream.kind !== 'file') enqueueFormats(card, quality);
  if (stream.variants) setVariantsChip(card, stream.variants);

  return card;
}

function setVariantsChip(card, count) {
  const chip = card.querySelector('.card-variants');
  if (!chip) return;
  i18nText(chip, 'card.qualities', { count });
  chip.style.display = '';
}

let hinted = false;
function showToastOnce() {
  if (hinted) return;
  hinted = true;
  toast(t('card.downloadStarted'), 'ok');
}

/* ------------------------------ Formats ------------------------------ */

function enqueueFormats(card, select) {
  formatQueue.push({ card, select, streamId: card.dataset.id });
  pumpFormats();
}

function pumpFormats() {
  while (activeFormatJobs < 2 && formatQueue.length) {
    const job = formatQueue.shift();
    const stream = streams.get(job.streamId);
    if (!stream) continue;
    activeFormatJobs += 1;
    selectLoading(job.select);
    api.getFormats({ url: stream.url, pageUrl: stream.pageUrl, referer: stream.frameUrl || stream.pageUrl })
      .then((res) => {
        fillFormats(job.select, res && res.ok ? (res.data.formats || []) : []);
      })
      .catch((err) => {
        console.error('formats failed:', err && err.message ? err.message : String(err));
        fillFormats(job.select, []);
      })
      .finally(() => {
        activeFormatJobs -= 1;
        pumpFormats();
      });
  }
}

function selectLoading(select) {
  select.innerHTML = '';
  const opt = document.createElement('option');
  opt.value = '';
  i18nText(opt, 'card.fetchingFormats');
  select.appendChild(opt);
  select.disabled = true;
}

function fillFormats(select, formats) {
  select.innerHTML = '';
  const best = document.createElement('option');
  best.value = '';
  const top = formats[0] && formats[0].label ? formats[0].label : '';
  if (top) i18nText(best, 'card.bestTop', { top }); else i18nText(best, 'card.best');
  select.appendChild(best);

  for (const f of formats) {
    const opt = document.createElement('option');
    opt.value = f.id;
    const parts = [f.label];
    if (f.fps && f.fps > 30) parts.push(`${Math.round(f.fps)}fps`);
    if (f.size) parts.push(formatBytes(f.size));
    opt.textContent = parts.join(' · ');
    select.appendChild(opt);
  }

  select.value = '';
  select.disabled = false;
}

/* ------------------------------ Adding links ------------------------------ */

function addStream(stream) {
  if (stream.hidden) {
    streams.set(stream.id, stream);
    return;
  }
  if (streams.has(stream.id)) {
    const card = streamList.querySelector(`.card[data-id="${stream.id}"]`);
    if (card) {
      const g = groups.get(card.closest('.group')?.dataset.key || '');
      if (g) {
        g.body.prepend(card);
        refreshGroupCards(g);
      }
    }
    return;
  }

  streams.set(stream.id, stream);
  const card = makeCard(stream);
  const g = ensureGroup(stream);
  g.body.prepend(card);
  g.ids.add(stream.id);
  g.lastAt = stream.at;
  refreshGroupHead(g);
  refreshGroupCards(g);
  updateGroupStates();
  pruneGroups();
  updateCounters();
  updateCleanPlayerCards();

  btnStreams.classList.remove('pulse');
  void btnStreams.offsetWidth;
  btnStreams.classList.add('pulse');

  notifyCleanReady(stream);
}

api.onStreamFound(addStream);

api.onStreamSeen((id) => {
  const card = streamList.querySelector(`.card[data-id="${id}"]`);
  const stream = streams.get(id);
  if (card) {
    const g = groups.get(card.closest('.group')?.dataset.key || '');
    if (g) {
      if (stream) stream.at = Date.now();
      g.body.prepend(card);
      refreshGroupCards(g);
    }
  }
  notifyCleanReady(stream);
});

api.onStreamUpdate(({ id, variants, hiddenIds }) => {
  const stream = streams.get(id);
  if (stream) stream.variants = variants;
  const card = streamList.querySelector(`.card[data-id="${id}"]`);
  if (card && variants) setVariantsChip(card, variants);

  for (const hid of hiddenIds || []) {
    const hidden = streams.get(hid);
    if (hidden) { hidden.hidden = true; hidden.parentId = id; }
    removeCardFor(hid);
  }
  updateCounters();
});

api.onQuickDownload(async ({ url, pageUrl, referer }) => {
  if (!url) return;
  const res = await api.download({
    url,
    pageUrl: pageUrl || (() => { try { return view.getURL(); } catch { return ''; } })(),
    referer: referer || pageUrl || '',
    title: (() => { try { return view.getTitle(); } catch { return ''; } })(),
    kind: /\.m3u8(\?|#|$)/i.test(url) ? 'hls' : 'file',
  });
  if (res.ok) {
    showToastOnce();
  } else {
    toast(t('card.startFailed', { error: res.error }), 'err');
  }
});

api.onProtectionBlocked(({ kind, url, host, total }) => {
  if (!url) return;
  const key = kind === 'popup'
    ? (host ? 'protection.popupBlocked' : 'protection.popupBlockedPlain')
    : kind === 'redirect'
      ? (host ? 'protection.redirectBlocked' : 'protection.redirectBlockedPlain')
      : (host ? 'protection.navigationBlocked' : 'protection.navigationBlockedPlain');
  toast(t(key, { host: host || '', total: Number(total) || 0 }), 'shield', {
    actionLabel: t('common.open'),
    onAction: () => navigate(url),
    duration: 7000,
  });
});

api.onSnifferStats(({ segments }) => {
  if (segments > 0) i18nText(segmentCount, 'sidebar.segmentLive', { count: segments });
});

/* ------------------------------- Ad blocking ------------------------------- */

// Anti-ad-blocker notices are page overlays that hide content when a blocker is
// detected. They are not ads themselves: remove the overlay and unlock scrolling
// while the ad/tracker block engine keeps working. The observer catches checks
// that run after DOMContentLoaded; the initial sweep catches earlier ones.
const ANTI_ADBLOCK_BYPASS = `(() => {
  const selector = '[class*="adblock" i], [id*="adblock" i], [class*="ad-block" i], [id*="ad-block" i], [class*="ad_block" i], [id*="ad_block" i], [class*="anti-ad" i], [id*="anti-ad" i], [class*="antiadblock" i], [id*="antiadblock" i]';
  const isOverlay = (el) => {
    try {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width < 120 || rect.height < 60) return false;
      const z = Number.parseInt(style.zIndex, 10) || 0;
      return style.position === 'fixed' || style.position === 'absolute' || z >= 100
        || (rect.width >= window.innerWidth * 0.45 && rect.height >= window.innerHeight * 0.25);
    } catch (e) { return false; }
  };
  const removeFrom = (root) => {
    if (!root) return 0;
    let removed = 0;
    if (root.nodeType === 1 && root.matches && root.matches(selector) && isOverlay(root)) {
      root.remove();
      removed += 1;
    }
    if (root.querySelectorAll) {
      for (const el of root.querySelectorAll(selector)) {
        if (!el.isConnected) continue;
        if (isOverlay(el)) { el.remove(); removed += 1; }
      }
    }
    if (removed) {
      for (const el of [document.documentElement, document.body]) {
        if (!el) continue;
        try { el.style.setProperty('overflow', 'auto', 'important'); } catch (e) { /* ignore */ }
      }
    }
    return removed;
  };
  if (!window.__daveAntiAdblockGuard) {
    window.__daveAntiAdblockGuard = true;
    try {
      const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          if (!mutation.addedNodes || !mutation.addedNodes.length) continue;
          for (const node of mutation.addedNodes) removeFrom(node);
        }
      });
      observer.observe(document.documentElement || document, { childList: true, subtree: true });
      setTimeout(() => { try { observer.disconnect(); } catch (e) { /* ignore */ } }, 60000);
    } catch (e) { /* ignore */ }
  }
  removeFrom(document);
  return true;
})()`;

function renderAdblock(state) {
  if (!state) return;
  const available = state.available !== false;
  const enabled = Boolean(state.enabled) && available;
  const ads = Number(state.blocked) || 0;
  const popups = Number(state.popups) || 0;
  const redirects = Number(state.redirects) || 0;
  const total = ads + popups + redirects;
  btnAdblock.classList.toggle('active', enabled);
  btnAdblock.classList.toggle('off', !enabled);
  adblockCount.textContent = String(total);
  const label = (key) => {
    const vars = { count: total, ads, popups, redirects, total };
    i18nTitle(btnAdblock, key, vars);
    btnAdblock.setAttribute('data-i18n-aria', key);
    btnAdblock.setAttribute('aria-label', t(key, vars));
  };
  if (!available) label('adblock.unavailable');
  else if (enabled) label('adblock.active');
  else label('adblock.off');
  if (currentSettings) currentSettings.adblock = Boolean(state.enabled);
  const toggle = $('adblock-toggle');
  if (toggle) toggle.checked = Boolean(state.enabled);
}

function installAntiAdblockBypass(tab = activeTab) {
  if (!tab || !tab.view) return;
  let url = '';
  try { url = tab.view.getURL(); } catch { return; }
  if (!/^https?:\/\//i.test(url) || isPlayerUrl(url)) return;
  tab.view.executeJavaScript(ANTI_ADBLOCK_BYPASS).catch(() => {});
}

btnAdblock.addEventListener('click', async () => {
  const state = await api.toggleAdblock();
  renderAdblock(state);
  toast(t(state.enabled ? 'adblock.enabled' : 'adblock.disabled'));
});

api.onAdblockStats(renderAdblock);
api.adblockState().then(renderAdblock).catch(() => {});

/* ------------------------------- Bookmarks ------------------------------- */

let bookmarks = [];

function hashColor(text) {
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) % 360;
  return `hsl(${hash} 62% 46%)`;
}

function bookmarkIcon(url) {
  let letter = '?';
  try { letter = new URL(url).hostname.replace(/^www\./, '').charAt(0) || '?'; } catch { /* ignore */ }
  const el = document.createElement('span');
  el.className = 'bm-ico';
  el.textContent = letter;
  el.style.background = hashColor(url);
  return el;
}

function currentUrlForBookmark() {
  try {
    const url = view.getURL();
    return /^https?:/i.test(url) ? url : '';
  } catch { return ''; }
}

function updateStar() {
  const url = currentUrlForBookmark();
  const saved = Boolean(url) && bookmarks.some((b) => b.url === url);
  btnBookmark.classList.toggle('saved', saved);
  btnBookmark.disabled = !url;
  i18nTitle(btnBookmark, saved ? 'bookmark.remove' : 'bookmark.add');
}

function renderBookmarksBar() {
  bookmarksList.innerHTML = '';
  bookmarksBar.classList.toggle('hidden', bookmarks.length === 0);

  for (const bm of bookmarks) {
    const chip = document.createElement('a');
    chip.className = 'bm';
    chip.href = bm.url;
    chip.title = bm.url;

    const remove = document.createElement('span');
    remove.className = 'bm-x';
    remove.textContent = '×';
    remove.title = t('bookmarks.removeTitle');

    const title = document.createElement('span');
    title.className = 'bm-title';
    title.textContent = bm.title;

    chip.append(bookmarkIcon(bm.url), title, remove);

    chip.addEventListener('click', (e) => {
      e.preventDefault();
      navigate(bm.url);
    });

    remove.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      bookmarks = await api.removeBookmark(bm.id);
      renderBookmarksBar();
      updateStar();
      toast(t('bookmark.removed'));
    });

    bookmarksList.appendChild(chip);
  }
  updateStar();
}

async function toggleBookmark() {
  const url = currentUrlForBookmark();
  if (!url) return;
  const title = (() => { try { return view.getTitle() || ''; } catch { return ''; } })();
  const res = await api.toggleBookmark({ url, title });
  if (!res.ok) return;
  bookmarks = res.list;
  renderBookmarksBar();
  toast(t(res.added ? 'bookmark.added' : 'bookmark.removed'), res.added ? 'ok' : '');
}

btnBookmark.addEventListener('click', toggleBookmark);

/* Bookmark manager */

function renderBookmarkManager() {
  const list = $('bm-list');
  list.innerHTML = '';
  $('bm-count').textContent = t('bookmarks.count', { count: bookmarks.length });

  if (!bookmarks.length) {
    const empty = document.createElement('div');
    empty.className = 'bm-empty';
    empty.textContent = t('bookmarks.empty');
    list.appendChild(empty);
    return;
  }

  for (const bm of bookmarks) {
    const row = document.createElement('div');
    row.className = 'bm-row';

    const main = document.createElement('div');
    main.className = 'bm-row-main';

    const title = document.createElement('div');
    title.className = 'bm-row-title';
    title.textContent = bm.title;
    title.title = t('bookmarks.renameTitle');

    const url = document.createElement('div');
    url.className = 'bm-row-url';
    url.textContent = bm.url;

    main.append(title, url);

    title.addEventListener('dblclick', async () => {
      const next = prompt(t('bookmarks.renamePrompt'), bm.title);
      if (next == null) return;
      bookmarks = await api.updateBookmark({ id: bm.id, title: next });
      renderBookmarksBar();
      renderBookmarkManager();
    });

    const open = document.createElement('button');
    open.className = 'ghost-btn';
    open.textContent = t('common.open');
    open.addEventListener('click', () => {
      navigate(bm.url);
      $('bookmarks-modal').classList.add('hidden');
    });

    const del = document.createElement('button');
    del.className = 'ghost-btn';
    del.textContent = t('common.delete');
    del.addEventListener('click', async () => {
      bookmarks = await api.removeBookmark(bm.id);
      renderBookmarksBar();
      renderBookmarkManager();
    });

    row.append(bookmarkIcon(bm.url), main, open, del);
    list.appendChild(row);
  }
}

async function openBookmarkManager() {
  closeContinueWatching();
  bookmarks = await api.bookmarks();
  renderBookmarkManager();
  $('bookmarks-modal').classList.remove('hidden');
}

$('bookmarks-all').addEventListener('click', openBookmarkManager);
$('bookmarks-close').addEventListener('click', () => $('bookmarks-modal').classList.add('hidden'));
$('bm-done').addEventListener('click', () => $('bookmarks-modal').classList.add('hidden'));
$('bm-add-current').addEventListener('click', async () => {
  await toggleBookmark();
  renderBookmarkManager();
});
$('bm-clear').addEventListener('click', async () => {
  if (!bookmarks.length) return;
  const confirmed = await confirmAction({
    titleKey: 'bookmarks.clearConfirm',
    messageKey: 'bookmarks.clearConfirmBody',
    confirmKey: 'bookmarks.clear',
  });
  if (!confirmed) return;
  bookmarks = await api.clearBookmarks();
  renderBookmarksBar();
  renderBookmarkManager();
});

/* ------------------------------- Browsing history ------------------------------- */

let pageHistoryEntries = [];
let browseHistoryReturnFocus = null;
let browseHistoryLoadToken = 0;

const bhSearch = $('bh-search');
const bhList = $('bh-list');
const bhCount = $('bh-count');
const bhClear = $('bh-clear');

function formatHistoryDate(timestamp) {
  try {
    return new Intl.DateTimeFormat(currentLang === 'ar' ? 'ar' : 'en', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(timestamp));
  } catch {
    return new Date(timestamp).toLocaleString();
  }
}

function renderBrowseHistory() {
  if (!bhList) return;
  const query = String(bhSearch.value || '').trim().toLowerCase();
  const items = query
    ? pageHistoryEntries.filter((item) => `${item.title || ''}\n${item.url || ''}`.toLowerCase().includes(query))
    : pageHistoryEntries;
  bhList.textContent = '';
  bhCount.textContent = t('pageHistory.count', { count: items.length });
  bhClear.disabled = pageHistoryEntries.length === 0;

  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'bh-empty';
    empty.textContent = t(pageHistoryEntries.length ? 'pageHistory.noResults' : 'pageHistory.empty');
    bhList.appendChild(empty);
    return;
  }

  for (const entry of items) {
    const row = document.createElement('div');
    row.className = 'bh-row';
    row.setAttribute('role', 'listitem');

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'bh-open';
    open.title = entry.url || '';
    const title = document.createElement('span');
    title.className = 'bh-title';
    title.textContent = entry.title || entry.url || '';
    const url = document.createElement('span');
    url.className = 'bh-url';
    url.textContent = entry.url || '';
    open.append(title, url);
    open.addEventListener('click', () => {
      closeBrowseHistory();
      navigate(entry.url);
    });

    const side = document.createElement('div');
    side.className = 'bh-side';
    const when = document.createElement('span');
    when.className = 'bh-when';
    when.textContent = formatHistoryDate(entry.visitedAt);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'bh-remove';
    remove.textContent = '×';
    remove.title = t('pageHistory.removeTitle');
    remove.setAttribute('aria-label', t('pageHistory.removeTitle'));
    remove.addEventListener('click', async (event) => {
      event.stopPropagation();
      const updated = await api.removePageHistory(entry.url).catch(() => null);
      if (Array.isArray(updated)) pageHistoryEntries = updated;
      renderBrowseHistory();
    });
    side.append(when, remove);
    row.append(open, side);
    bhList.appendChild(row);
  }
}

function openBrowseHistory() {
  if (!browseHistoryModal) return;
  if (settingsModal && !settingsModal.classList.contains('hidden')) closeSettings();
  closeContinueWatching();
  if (historyModal && !historyModal.classList.contains('hidden')) historyModal.classList.add('hidden');
  const bookmarksModal = $('bookmarks-modal');
  if (bookmarksModal && !bookmarksModal.classList.contains('hidden')) bookmarksModal.classList.add('hidden');
  if (guideModal && !guideModal.classList.contains('hidden')) closeGuide();
  browseHistoryReturnFocus = document.activeElement;
  bhSearch.value = '';
  browseHistoryModal.classList.remove('hidden');
  renderBrowseHistory();
  setTimeout(() => {
    if (!browseHistoryModal.classList.contains('hidden')) bhSearch.focus();
  }, 30);
  const token = ++browseHistoryLoadToken;
  api.pageHistory().then((list) => {
    if (token !== browseHistoryLoadToken) return;
    pageHistoryEntries = Array.isArray(list) ? list : [];
    if (!browseHistoryModal.classList.contains('hidden')) renderBrowseHistory();
  }).catch(() => {});
}

function closeBrowseHistory() {
  if (!browseHistoryModal || browseHistoryModal.classList.contains('hidden')) return;
  browseHistoryModal.classList.add('hidden');
  if (browseHistoryReturnFocus && browseHistoryReturnFocus.isConnected) browseHistoryReturnFocus.focus();
  browseHistoryReturnFocus = null;
}

function toggleBrowseHistory() {
  if (confirmOpen) return;
  if (browseHistoryModal && !browseHistoryModal.classList.contains('hidden')) closeBrowseHistory();
  else openBrowseHistory();
}

$('btn-browse-history').addEventListener('click', openBrowseHistory);
$('bh-close').addEventListener('click', closeBrowseHistory);
$('bh-done').addEventListener('click', closeBrowseHistory);
bhSearch.addEventListener('input', renderBrowseHistory);
bhClear.addEventListener('click', async () => {
  if (!pageHistoryEntries.length) return;
  const confirmed = await confirmAction({
    titleKey: 'pageHistory.clearConfirm',
    messageKey: 'pageHistory.clearConfirmBody',
    confirmKey: 'pageHistory.clear',
  });
  if (!confirmed) return;
  const cleared = await api.clearPageHistory().catch(() => false);
  if (!cleared) return;
  pageHistoryEntries = [];
  renderBrowseHistory();
  toast(t('pageHistory.cleared'), 'ok');
});
api.onHistoryToggle(toggleBrowseHistory);

window.addEventListener('dave:language', () => {
  if (browseHistoryModal && !browseHistoryModal.classList.contains('hidden')) renderBrowseHistory();
});

/* ------------------------------ Continue watching ------------------------------ */

function formatWatchClock(value) {
  let total = Math.max(0, Math.floor(Number(value) || 0));
  const hours = Math.floor(total / 3600);
  total %= 3600;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return hours
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function renderContinueWatching() {
  const list = $('continue-list');
  const clear = $('continue-clear');
  if (!list) return;
  list.textContent = '';
  clear?.classList.toggle('hidden', continueEntries.length === 0);

  if (!continueEntries.length) {
    const empty = document.createElement('div');
    empty.className = 'continue-empty';
    empty.textContent = t('continue.empty');
    list.appendChild(empty);
    return;
  }

  for (const entry of continueEntries) {
    const row = document.createElement('div');
    row.className = 'continue-item';
    row.setAttribute('role', 'listitem');

    const icon = document.createElement('span');
    icon.className = 'continue-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = '<svg class="ic"><use href="#i-play"/></svg>';

    const main = document.createElement('div');
    main.className = 'continue-main';
    const title = document.createElement('div');
    title.className = 'continue-title';
    title.textContent = entry.title || t('continue.title');
    title.title = entry.title || '';
    const meta = document.createElement('div');
    meta.className = 'continue-meta';
    const stopped = document.createElement('span');
    stopped.textContent = t('continue.stoppedAt', {
      time: formatWatchClock(entry.time),
      duration: formatWatchClock(entry.duration),
    });
    const when = document.createElement('span');
    when.className = 'continue-when';
    when.textContent = entry.at ? formatHistoryDate(entry.at) : '';
    meta.append(stopped, when);
    const bar = document.createElement('div');
    bar.className = 'continue-bar';
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    const percent = Math.max(0, Math.min(100, Math.round(Number(entry.progress || 0) * 100)));
    bar.setAttribute('aria-valuenow', String(percent));
    const fill = document.createElement('i');
    fill.style.width = `${percent}%`;
    bar.appendChild(fill);
    main.append(title, meta, bar);

    const actions = document.createElement('div');
    actions.className = 'continue-actions';
    const resume = document.createElement('button');
    resume.type = 'button';
    resume.className = 'btn primary continue-go';
    resume.textContent = t('continue.resume');
    resume.addEventListener('click', () => openContinueEntry(entry));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'continue-remove';
    remove.textContent = '×';
    remove.title = t('continue.remove');
    remove.setAttribute('aria-label', t('continue.remove'));
    remove.addEventListener('click', async (event) => {
      event.stopPropagation();
      const updated = await api.removeWatch(entry.id).catch(() => null);
      if (Array.isArray(updated)) continueEntries = updated;
      renderContinueWatching();
    });
    actions.append(resume, remove);
    row.append(icon, main, actions);
    list.appendChild(row);
  }
}

async function openContinueEntry(entry) {
  if (!entry || !entry.streamUrl) return;
  cancelLinkRefresh();
  const targetTab = activeTab;
  const targetView = view;
  if (!targetTab || !targetView) return;
  if (!playerToken) {
    try { playerToken = await api.playerToken(); } catch { /* ignore */ }
  }
  if (!tabs.includes(targetTab) || targetTab.view !== targetView) return;
  const url = new URL('player.html', location.href);
  url.searchParams.set('src', entry.streamUrl);
  url.searchParams.set('type', entry.type || 'file');
  url.searchParams.set('ref', entry.ref || entry.pageUrl || '');
  url.searchParams.set('page', entry.pageUrl || '');
  url.searchParams.set('title', entry.title || '');
  if (entry.key) url.searchParams.set('key', entry.key);
  url.searchParams.set('resume', '1');
  url.searchParams.set('t', playerToken);
  targetTab.playerPageKey = pageKey(entry.pageUrl || entry.ref || '');
  if (activeTab === targetTab) playerPageKey = targetTab.playerPageKey;
  closeContinueWatching();
  api.allowNavigation();
  targetView.loadURL(url.href).catch(() => toast(t('card.playerOpenFailed'), 'err'));
}

function openContinueWatching() {
  if (!continueModal) return;
  if (settingsModal && !settingsModal.classList.contains('hidden')) closeSettings();
  if (historyModal && !historyModal.classList.contains('hidden')) historyModal.classList.add('hidden');
  closeBrowseHistory();
  const bookmarksModal = $('bookmarks-modal');
  if (bookmarksModal && !bookmarksModal.classList.contains('hidden')) bookmarksModal.classList.add('hidden');
  if (guideModal && !guideModal.classList.contains('hidden')) closeGuide();
  continueReturnFocus = document.activeElement;
  continueModal.classList.remove('hidden');
  const list = $('continue-list');
  if (list) list.textContent = '';
  const token = ++continueLoadToken;
  api.watchList().then((entries) => {
    if (token !== continueLoadToken) return;
    continueEntries = Array.isArray(entries) ? entries : [];
    renderContinueWatching();
  }).catch(() => {
    if (token !== continueLoadToken) return;
    continueEntries = [];
    renderContinueWatching();
  });
  setTimeout(() => {
    if (continueModal.classList.contains('hidden')) return;
    const first = $('continue-list')?.querySelector('.continue-go');
    (first || $('continue-close'))?.focus();
  }, 80);
}

function closeContinueWatching() {
  if (!continueModal || continueModal.classList.contains('hidden')) return;
  continueModal.classList.add('hidden');
  if (continueReturnFocus && continueReturnFocus.isConnected) continueReturnFocus.focus();
  continueReturnFocus = null;
}

$('btn-continue').addEventListener('click', openContinueWatching);
$('continue-close').addEventListener('click', closeContinueWatching);
$('continue-done').addEventListener('click', closeContinueWatching);
$('continue-clear').addEventListener('click', async () => {
  if (!continueEntries.length) return;
  const confirmed = await confirmAction({
    titleKey: 'continue.clearConfirm',
    messageKey: 'continue.clearConfirmBody',
    confirmKey: 'continue.clear',
  });
  if (!confirmed) return;
  const entries = await api.clearWatch().catch(() => null);
  if (Array.isArray(entries)) continueEntries = entries;
  renderContinueWatching();
  toast(t('continue.cleared'), 'ok');
});

window.addEventListener('dave:language', () => {
  if (continueModal && !continueModal.classList.contains('hidden')) renderContinueWatching();
});

/* ------------------------------- Auto-split ------------------------------- */

let splitEnabled = false;

function renderSplitToggle() {
  btnSplit.classList.toggle('on', splitEnabled);
  btnSplit.setAttribute('aria-pressed', String(splitEnabled));
  i18nTitle(btnSplit, splitEnabled ? 'split.onTitle' : 'split.offTitle');
  const box = $('split-rec');
  if (box) box.checked = splitEnabled;
}

async function loadSplitState() {
  try {
    const s = await api.getSettings();
    splitEnabled = Boolean(s && s.splitRecordings === true);
  } catch { splitEnabled = false; }
  renderSplitToggle();
}

btnSplit.addEventListener('click', async () => {
  splitEnabled = !splitEnabled;
  try { await api.setSettings({ splitRecordings: splitEnabled }); } catch { /* ignore */ }
  renderSplitToggle();
  toast(splitEnabled
    ? t('split.enabled')
    : t('split.disabled'), 'ok');
});

/* ------------------------------- Save format ------------------------------- */

const FORMAT_LABELS = { webm: 'WebM', mp3: 'MP3', m4a: 'M4A', wav: 'WAV' };

function renderFormat(fmt) {
  const f = FORMAT_LABELS[fmt] ? fmt : 'webm';
  if (formatSelect) formatSelect.value = f;
  if (formatSettings) formatSettings.value = f;
}

async function loadRecordFormat() {
  try {
    const s = await api.getSettings();
    renderFormat(s.recordFormat || 'webm');
  } catch { renderFormat('webm'); }
}

async function setRecordFormat(fmt) {
  renderFormat(fmt);
  try { await api.setSettings({ recordFormat: fmt }); } catch { /* ignore */ }
  toast(t('format.changed', { format: FORMAT_LABELS[fmt] || fmt }), 'ok');
}

if (formatSelect) formatSelect.addEventListener('change', () => setRecordFormat(formatSelect.value));
if (formatSettings) formatSettings.addEventListener('change', () => setRecordFormat(formatSettings.value));

/* ------------------------------- Recording ------------------------------- */

let recording = false;
let recTimer = null;
let recWatch = null;
let recStartedAt = 0;
let recTargetTab = null;
let recTargetView = null;
let recIdleSince = 0;
let recWatchBusy = false;

const REC_START = `(() => {
  if (window.__bvRec && window.__bvRec.rec && window.__bvRec.rec.state !== 'inactive') return 'busy';
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC || typeof MediaRecorder === 'undefined') return 'unsupported';

  const ac = new AC();
  const dest = ac.createMediaStreamDestination();
  const analyser = ac.createAnalyser();
  analyser.fftSize = 1024;
  analyser.smoothingTimeConstant = 0.2;
  analyser.connect(dest);
  const audioSamples = new Float32Array(analyser.fftSize);
  const attached = new Map(); // el -> { key, node, track, stream }
  const boundaries = [];      // track switch times (seconds from recording start)
  let activeKey = null;
  let started = false;
  let startedAt = 0;
  let hasPlayed = false;
  let lastAudibleAt = performance.now();

  window.__bvLastSegments = null;

  const collect = (root, out) => {
    try {
      root.querySelectorAll('audio,video').forEach((el) => out.add(el));
      root.querySelectorAll('*').forEach((el) => { if (el.shadowRoot) collect(el.shadowRoot, out); });
      root.querySelectorAll('iframe').forEach((f) => { try { if (f.contentDocument) collect(f.contentDocument, out); } catch { /* cross-origin */ } });
    } catch { /* ignore */ }
  };

  const allMedia = () => {
    const out = new Set();
    collect(document, out);
    return out;
  };

  const detach = (el) => {
    const cur = attached.get(el);
    if (!cur) return;
    try { cur.node.disconnect(); } catch { /* ignore */ }
    try { cur.stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    attached.delete(el);
  };

  let lastEmptiedAt = 0;

  const noteSwitch = (key, el) => {
    if (!key) return;
    if (!started || activeKey === null) { activeKey = key; return; }
    if (key === activeKey) return;

    // estimated switch moment from the new source playback time
    const played = Number(el.currentTime) || 0;
    const tPlay = Math.max(0, (performance.now() - startedAt) / 1000 - played);

    // moment the element was emptied from the previous source — before new audio starts (safer: never cuts the start)
    let t = tPlay;
    const sinceEmpty = performance.now() - lastEmptiedAt;
    if (lastEmptiedAt > 0 && sinceEmpty >= 0 && sinceEmpty < 5000) {
      const tEmpty = Math.max(0, (lastEmptiedAt - startedAt) / 1000);
      if (tEmpty <= tPlay && tEmpty > 0) t = tEmpty;
    }

    if (boundaries.length === 0 || t - boundaries[boundaries.length - 1] > 0.8) {
      boundaries.push(t);
      try { console.log('[bv-rec] switch ' + t.toFixed(2) + ' (tPlay=' + tPlay.toFixed(2) + ')'); } catch { /* ignore */ }
    }
    activeKey = key;
  };

  const attach = (el) => {
    if (!el || typeof el.captureStream !== 'function') return;
    const key = String(el.currentSrc || el.src || '');
    const cur = attached.get(el);
    if (cur && cur.key === key && cur.track && cur.track.readyState === 'live') return;
    if (cur) detach(el);
    if (el.readyState < 1) return; // data not loaded yet
    try {
      const stream = el.captureStream();
      const track = stream.getAudioTracks()[0];
      if (!track) return;
      const node = ac.createMediaStreamSource(stream);
      node.connect(analyser);
      attached.set(el, { key, node, track, stream });
      hasPlayed = true;
      lastAudibleAt = performance.now();
      noteSwitch(key, el);
      try { console.log('[bv-rec] attach ' + el.tagName + ' ' + key.slice(0, 70)); } catch { /* ignore */ }
    } catch { /* ignore */ }
  };

  const scan = () => {
    allMedia().forEach((el) => {
      if (!el.paused && !el.ended) attach(el);
    });
  };
  scan();

  if (allMedia().size === 0) {
    try { ac.close(); } catch { /* ignore */ }
    return 'no-media';
  }

  const measure = () => {
    try {
      analyser.getFloatTimeDomainData(audioSamples);
      let peak = 0;
      for (let i = 0; i < audioSamples.length; i += 1) {
        const v = audioSamples[i] < 0 ? -audioSamples[i] : audioSamples[i];
        if (v > peak) peak = v;
      }
      if (peak > 0.002) lastAudibleAt = performance.now();
    } catch { /* ignore */ }
  };
  const poll = setInterval(() => { scan(); measure(); }, 400);
  const onPlay = (e) => { try { attach(e.target); } catch { /* ignore */ } };
  document.addEventListener('play', onPlay, true);
  document.addEventListener('playing', onPlay, true);

  const onEmptied = (e) => {
    const el = e.target;
    if (el && (el.tagName === 'AUDIO' || el.tagName === 'VIDEO')) lastEmptiedAt = performance.now();
  };
  document.addEventListener('emptied', onEmptied, true);

  const mime = ['audio/webm;codecs=opus', 'audio/webm'].find((m) => MediaRecorder.isTypeSupported(m)) || 'audio/webm';
  const rec = new MediaRecorder(dest.stream, { mimeType: mime, audioBitsPerSecond: 160000 });
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };

  rec.onstop = () => {
    try { console.log('[bv-rec] stop chunks=' + chunks.length + ' boundaries=' + boundaries.join(',')); } catch { /* ignore */ }
    clearInterval(poll);
    document.removeEventListener('play', onPlay, true);
    document.removeEventListener('playing', onPlay, true);
    document.removeEventListener('emptied', onEmptied, true);
    try { analyser.disconnect(); } catch { /* ignore */ }
    try { ac.close(); } catch { /* ignore */ }
    window.__bvLastSegments = {
      boundaries: boundaries.slice(),
      duration: started ? (performance.now() - startedAt) / 1000 : 0,
    };
    const blob = new Blob(chunks, { type: mime.split(';')[0] });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'bv-rec-audio-' + Date.now() + '.webm';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.__bvRec = null;
  };

  rec.start(1000);
  startedAt = performance.now();
  started = true;
  try { ac.resume(); } catch { /* ignore */ }
  const status = () => {
    measure();
    scan();
    let active = 0;
    for (const [el, info] of attached) {
      try {
        if (info.track && info.track.readyState === 'live' && !el.paused && !el.ended) active += 1;
      } catch { /* ignore */ }
    }
    return {
      state: rec.state,
      active,
      hasPlayed,
      silenceMs: hasPlayed ? Math.max(0, performance.now() - lastAudibleAt) : 0,
    };
  };
  window.__bvRec = { rec, ac, dest, attached, boundaries, status };
  return 'recording:audio';
})()`;

const REC_STOP = `(() => {
  if (!window.__bvRec) return 'none';
  try { window.__bvRec.rec.stop(); } catch { /* ignore */ }
  return 'stopped';
})()`;

function stopRecordTimers() {
  clearInterval(recTimer);
  clearInterval(recWatch);
  recTimer = null;
  recWatch = null;
  recIdleSince = 0;
  recWatchBusy = false;
}

function setRecordButton(on) {
  btnRecord.classList.toggle('recording', on);
  i18nText(btnRecord.querySelector('b'), on ? 'record.stop' : 'record.button');
}

async function autoStopRecording(reason) {
  if (!recording) return;
  const target = recTargetView;
  recording = false;
  stopRecordTimers();
  setRecordButton(false);
  try { if (target) await target.executeJavaScript(REC_STOP); } catch { /* ignore */ }
  toast(t(reason === 'silence' ? 'record.autoSilence' : 'record.autoEnded'), 'ok', { duration: 6000 });
}

btnRecord.addEventListener('click', async () => {
  if (!recording) {
    if (!view || !activeTab) return;
    const targetTab = activeTab;
    const targetView = view;
    let res = '';
    try { res = await targetView.executeJavaScript(REC_START, true); } catch { res = 'error'; }
    if (String(res).startsWith('recording')) {
      if (!tabs.includes(targetTab) || targetTab.view !== targetView) {
        try { await targetView.executeJavaScript(REC_STOP); } catch { /* ignore */ }
        return;
      }
      recTargetTab = targetTab;
      recTargetView = targetView;
      recording = true;
      recStartedAt = Date.now();
      recIdleSince = 0;
      recWatchBusy = false;
      setRecordButton(true);

      recTimer = setInterval(() => {
        const sec = Math.floor((Date.now() - recStartedAt) / 1000);
        const mm = String(Math.floor(sec / 60)).padStart(2, '0');
        const ss = String(sec % 60).padStart(2, '0');
        btnRecord.querySelector('b').textContent = t('record.stopTime', { time: mm + ':' + ss });
      }, 1000);

      // Watch the recorder state and end the recording when playback finishes
      // or (optionally) when the captured audio stays silent.
      recWatch = setInterval(async () => {
        if (!recording || recWatchBusy) return;
        recWatchBusy = true;
        try {
          if (!recTargetTab || !recTargetView || !tabs.includes(recTargetTab)
            || recTargetTab.view !== recTargetView) {
            recording = false;
            stopRecordTimers();
            setRecordButton(false);
            return;
          }
          let status = null;
          try {
            status = await recTargetView.executeJavaScript(
              "window.__bvRec && typeof window.__bvRec.status === 'function' ? window.__bvRec.status() : { state: window.__bvRec ? window.__bvRec.rec.state : 'none' }"
            );
          } catch { return; }
          if (!status || status.state === 'inactive' || status.state === 'none') {
            recording = false;
            stopRecordTimers();
            setRecordButton(false);
            return;
          }
          if (!status.hasPlayed) {
            recIdleSince = 0;
            return;
          }
          const active = Number(status.active) || 0;
          if (active > 0) recIdleSince = 0;
          else if (!recIdleSince) recIdleSince = Date.now();
          const idleMs = recIdleSince ? Date.now() - recIdleSince : 0;
          const autoStop = !currentSettings || currentSettings.recordAutoStop !== false;
          const silenceSec = Math.max(0, Number(currentSettings && currentSettings.recordSilenceStop) || 0);
          const silenceMs = Number(status.silenceMs) || 0;
          if (autoStop && idleMs >= 10000) {
            await autoStopRecording('ended');
            return;
          }
          if (silenceSec > 0 && silenceMs >= silenceSec * 1000) {
            await autoStopRecording('silence');
          }
        } finally {
          recWatchBusy = false;
        }
      }, 1000);

      toast(t((!currentSettings || currentSettings.recordAutoStop !== false)
        ? 'record.startedAuto' : 'record.started'));
    } else if (res === 'no-media') {
      toast(t('record.playFirst'), 'err');
    } else {
      toast(t('record.unavailable'), 'err');
    }
    return;
  }

  if (recTargetView && recTargetTab && tabs.includes(recTargetTab)
    && recTargetTab.view === recTargetView) {
    try { await recTargetView.executeJavaScript(REC_STOP); } catch { /* ignore */ }
  }
  recording = false;
  stopRecordTimers();
  setRecordButton(false);
  toast(t('record.saving'));
});

function addRecordRow(file, label) {
  dlList.prepend((() => {
    const row = document.createElement('div');
    row.className = 'dl-item done';
    const name = document.createElement('div');
    name.className = 'dl-title';
    name.textContent = file.split('/').pop();
    const meta = document.createElement('div');
    meta.className = 'dl-meta';
    meta.textContent = label;
    const open = document.createElement('button');
    open.className = 'btn primary';
    open.textContent = t('common.openFolder');
    open.addEventListener('click', () => api.openFolder(file));
    const act = document.createElement('div');
    act.className = 'dl-act';
    act.appendChild(open);
    row.append(name, act, meta);
    return row;
  })());
}

loadSplitState();
loadRecordFormat();

api.onRecordDone(async ({ path, filename, error }) => {
  if (error) { toast(t('record.saveFailed', { error }), 'err'); return; }

  // auto-split the recording at track change times
  let segments = null;
  try {
    const recordView = recTargetTab && recTargetView && tabs.includes(recTargetTab)
      && recTargetTab.view === recTargetView ? recTargetView : null;
    if (recordView) segments = await recordView.executeJavaScript('window.__bvLastSegments || null');
  } catch { /* ignore */ }
  const boundaries = segments && Array.isArray(segments.boundaries) ? segments.boundaries : [];
  const recDuration = segments && Number(segments.duration) ? Number(segments.duration) : 0;

  // always store switch points next to the file (for later re-splitting)
  if (boundaries.length > 0) {
    try { await api.saveRecordSegments(path, boundaries, recDuration); } catch { /* ignore */ }
  }

  let canSplit = false;
  if (boundaries.length > 0) {
    try {
      const s = await api.getSettings();
      canSplit = Boolean(s && s.splitRecordings === true);
    } catch { canSplit = false; }
  }

  if (boundaries.length > 0 && canSplit) {
    toast(t('record.splitInProgress'));
    let res = null;
    try { res = await api.splitRecording(path, boundaries); } catch { /* ignore */ }
    if (res && res.skipped) {
      toast(t('record.saved', { name: filename }), 'ok');
      addRecordRow(path, t('record.fromPlayer'));
      return;
    }
    if (res && res.ok && Array.isArray(res.files) && res.files.length > 1) {
      res.files.forEach((f, i) => addRecordRow(f, t('record.part', { index: i + 1, count: res.files.length })));
      toast(t('record.splitDone', { count: res.files.length }), 'ok');
      return;
    }
    toast(t('record.splitFailed'), 'err');
    addRecordRow(path, t('record.fromPlayer'));
    return;
  }

  toast(t('record.saved', { name: filename }), 'ok');
  addRecordRow(path, t('record.fromPlayer'));
});

/* ------------------------------- Downloads ------------------------------- */

const dlRows = new Map();

function ensurePanel() {
  downloadsPanel.classList.remove('hidden');
}

function makeRow(id, title, append = false) {
  const row = document.createElement('div');
  row.className = 'dl-item';
  row.dataset.id = id;

  const name = document.createElement('div');
  name.className = 'dl-title';
  name.textContent = title || t('dl.video');

  const meta = document.createElement('div');
  meta.className = 'dl-meta';
  meta.textContent = t('dl.preparing');

  const act = document.createElement('div');
  act.className = 'dl-act';

  const track = document.createElement('div');
  track.className = 'track';
  const fill = document.createElement('i');
  track.appendChild(fill);

  row.append(name, act, meta, track);
  if (append) dlList.appendChild(row);
  else dlList.prepend(row);

  return { row, name, meta, fill, act, actionsKey: '', status: '', path: '' };
}

function setDownloadActions(item, key, actions) {
  if (item.actionsKey === key) return;
  item.actionsKey = key;
  item.act.textContent = '';
  for (const action of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = action.className || 'ghost-btn';
    btn.textContent = action.label;
    if (action.title) btn.title = action.title;
    btn.addEventListener('click', () => {
      try {
        const result = action.onClick();
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch { /* ignore */ }
    });
    item.act.appendChild(btn);
  }
}

function downloadActions(id, item) {
  const pause = { label: t('dl.pause'), onClick: () => api.pauseDownload(id) };
  const cancel = { label: t('dl.cancel'), onClick: () => api.cancelDownload(id) };
  const resume = { label: t('dl.resume'), className: 'btn primary', onClick: () => api.resumeDownload(id) };
  const retry = { label: t('dl.retry'), className: 'btn primary', onClick: () => api.resumeDownload(id) };
  const open = { label: t('common.openFolder'), className: 'btn primary', onClick: () => api.openFolder(item.path || null) };

  if (['starting', 'resuming', 'downloading', 'merging'].includes(item.status)) return ['active', [pause, cancel]];
  if (item.status === 'pausing') return ['pausing', [cancel]];
  if (item.status === 'paused') return ['paused', [resume, cancel]];
  if (item.status === 'retrying') return ['retrying', [pause, cancel]];
  if (item.status === 'error') return ['error', [retry, cancel]];
  if (item.status === 'done') return ['done', [open]];
  return ['none', []];
}

function applyDownloadEvent(ev, initial = false) {
  const { id, status } = ev;
  let item = dlRows.get(id);

  if (!item) {
    const title = ev.filename || (initial ? ev.displayName : '') || ev.title || t('dl.video');
    item = makeRow(id, title, initial);
    dlRows.set(id, item);
    ensurePanel();
  }

  item.status = status;
  item.path = ev.path || item.path;
  item.last = ev;
  const pct = Math.max(0, Math.min(100, Number(ev.percent) || 0));
  item.row.classList.toggle('done', status === 'done');
  item.row.classList.toggle('error', status === 'error');
  item.meta.title = '';

  if (status === 'starting') {
    item.meta.textContent = t('dl.preparing');
    item.fill.style.width = `${pct}%`;
    if (ev.title) item.name.textContent = ev.title;
  } else if (status === 'resuming') {
    item.meta.textContent = t('dl.resuming');
    item.fill.style.width = `${pct}%`;
    if (ev.title) item.name.textContent = ev.title;
  } else if (status === 'downloading') {
    if (ev.filename) item.name.textContent = ev.filename;
    item.fill.style.width = `${pct}%`;
    const bits = [`${pct.toFixed(1)}%`];
    if (ev.speed) bits.push(ev.speed);
    if (ev.eta && ev.eta !== 'Unknown') bits.push(t('dl.remaining', { eta: ev.eta }));
    if (ev.total) bits.push(`${formatBytes(ev.downloaded)} / ${formatBytes(ev.total)}`);
    item.meta.textContent = bits.join(' · ');
  } else if (status === 'merging') {
    item.meta.textContent = t('dl.merging');
    item.fill.style.width = '99%';
  } else if (status === 'pausing') {
    item.meta.textContent = t('dl.pausing');
  } else if (status === 'paused') {
    item.fill.style.width = `${pct}%`;
    item.meta.textContent = pct > 0
      ? t('dl.pausedAt', { percent: String(Math.round(pct)) })
      : t('dl.paused');
  } else if (status === 'retrying') {
    item.meta.textContent = t('dl.retrying', {
      attempt: String(ev.attempt || 1),
      max: String(ev.max || 2),
    });
    if (ev.message) item.meta.title = ev.message;
    item.fill.style.width = `${pct}%`;
  } else if (status === 'done') {
    item.fill.style.width = '100%';
    item.name.textContent = ev.filename || item.name.textContent;
    item.meta.textContent = t('dl.complete');
    if (!initial) toast(t('dl.completeToast'), 'ok');
  } else if (status === 'cancelled') {
    item.meta.textContent = t('dl.cancelled');
    item.fill.style.width = '0%';
    setTimeout(() => {
      item.row.remove();
      dlRows.delete(id);
    }, 2500);
  } else if (status === 'error') {
    item.meta.textContent = ev.message || t('dl.failed');
    item.meta.title = ev.message || '';
    if (!initial) toast(t('card.downloadFailedHint'), 'err');
  }

  const [key, actions] = downloadActions(id, item);
  setDownloadActions(item, key, actions);
}

api.onDownloadEvent((ev) => {
  applyDownloadEvent(ev, false);
});

window.addEventListener('dave:language', () => {
  for (const item of dlRows.values()) {
    if (!item.last) continue;
    item.actionsKey = '';
    applyDownloadEvent(item.last, true);
  }
});

/* ------------------------------- Maintenance ------------------------------- */

async function clearCache(withCookies) {
  if (withCookies) {
    const confirmed = await confirmAction({
      titleKey: 'settings.clearCookies',
      messageKey: 'cache.cookiesConfirm',
      confirmKey: 'common.continue',
    });
    if (!confirmed) return;
  }
  const res = await api.clearCache({ cookies: withCookies });
  if (res && res.ok) {
    try { view.reloadIgnoringCache(); } catch { /* ignore */ }
    toast(withCookies ? t('cache.cookiesDone') : t('cache.cacheDone'), 'ok');
  } else {
    toast(t('cache.failed'), 'err');
  }
}

/* ------------------------------- Settings ------------------------------- */

let autoCleanAfterSettings = false;

function renderAutoCleanUI() {
  if (!currentSettings) return;
  const auto = currentSettings.autoCleanPlayer === true;
  const box = $('auto-clean-exceptions');
  if (box) box.classList.toggle('hidden', !auto);
  if (!auto) return;

  const excluded = Array.isArray(currentSettings.autoCleanExcluded) ? currentSettings.autoCleanExcluded : [];
  const list = $('auto-excluded-list');
  if (list) {
    list.innerHTML = '';
    for (const host of excluded) {
      const chip = document.createElement('span');
      chip.className = 'excluded-chip';
      const name = document.createElement('span');
      name.textContent = host;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'excluded-remove';
      remove.textContent = '×';
      remove.setAttribute('data-i18n-title', 'settings.autoCleanRemove');
      remove.setAttribute('data-i18n-aria', 'settings.autoCleanRemove');
      remove.title = t('settings.autoCleanRemove');
      remove.setAttribute('aria-label', t('settings.autoCleanRemove'));
      remove.addEventListener('click', () => { changeAutoExcluded(host, false); });
      chip.append(name, remove);
      list.appendChild(chip);
    }
  }
  const empty = $('auto-excluded-empty');
  if (empty) empty.classList.toggle('hidden', excluded.length > 0);

  const btn = $('btn-exclude-site');
  if (btn) {
    const site = currentSiteKey();
    const already = Boolean(site) && excluded.includes(site);
    const key = !site ? 'settings.autoCleanNoSite' : already ? 'settings.autoCleanAlready' : 'settings.autoCleanAdd';
    btn.disabled = !site || already;
    i18nTitle(btn, key);
    btn.setAttribute('data-i18n-aria', key);
    btn.setAttribute('aria-label', t(key));
  }
}

function renderBlockedSitesUI() {
  if (!currentSettings) return;
  const blocked = Array.isArray(currentSettings.blockedHosts) ? currentSettings.blockedHosts : [];
  const btn = $('btn-clear-blocked');
  if (btn) btn.disabled = blocked.length === 0;
  const hint = $('blocked-hint');
  if (hint) i18nText(hint, 'settings.blockedHint', { count: blocked.length });
}

async function changeAutoExcluded(host, add) {
  if (!currentSettings) return;
  const next = new Set(Array.isArray(currentSettings.autoCleanExcluded) ? currentSettings.autoCleanExcluded : []);
  if (add) next.add(host); else next.delete(host);
  const list = [...next];
  currentSettings.autoCleanExcluded = list;
  await api.setSettings({ autoCleanExcluded: list });
  renderAutoCleanUI();
  if (add) toast(t('settings.autoCleanAdded', { host }), 'ok');
}

async function refreshSettings() {
  currentSettings = await api.getSettings();
  $('out-dir').value = currentSettings.outputDir;
  $('auto-sniff').checked = Boolean(currentSettings.autoSniff);
  $('adblock-toggle').checked = currentSettings.adblock !== false;
  $('split-rec').checked = currentSettings.splitRecordings === true;
  if (autoStopRec) autoStopRec.checked = currentSettings.recordAutoStop !== false;
  if (silenceStopSelect) silenceStopSelect.value = String(Number(currentSettings.recordSilenceStop) || 0);
  $('auto-clean').checked = currentSettings.autoCleanPlayer === true;
  renderAutoCleanUI();
  renderBlockedSitesUI();
  renderFormat(currentSettings.recordFormat || 'webm');
  const langSel = $('language-select');
  if (langSel) langSel.value = currentSettings.lang === 'ar' ? 'ar' : 'en';
  const updateAuto = $('update-auto');
  if (updateAuto) updateAuto.checked = currentSettings.updateCheck !== false;
  $('record-history').checked = currentSettings.recordHistory !== false;
  $('history-retention').value = String(currentSettings.historyRetentionDays || 0);
  $('hardware-acceleration').checked = currentSettings.hardwareAcceleration !== false;
  const gpu = currentSettings.gpu || null;
  const gpuActive = gpu && (gpu.videoDecode === 'enabled' || gpu.videoDecode === 'enabled_on');
  $('about-gpu').textContent = gpu ? t(gpuActive ? 'settings.gpuActive' : 'settings.gpuSoftware') : '—';
  renderUpdateUi();
  $('about-version').textContent = currentSettings.version;
  $('about-ytdlp').textContent = currentSettings.bundled ? t('settings.bundled') : currentSettings.ytdlp;
  $('about-ffmpeg').textContent = currentSettings.ffmpeg.includes('resources')
    ? t('settings.bundled')
    : currentSettings.ffmpeg;
}

function closeSettings() {
  settingsModal.classList.add('hidden');
  if (!autoCleanAfterSettings) return;
  autoCleanAfterSettings = false;
  scheduleAutoClean(currentPageKey());
}

async function openSettings() {
  if (torGateActive) return;
  closeContinueWatching();
  await refreshSettings();
  await refreshTorStatus();
  autoCleanAfterSettings = false;
  settingsModal.classList.remove('hidden');
}
btnSettings.addEventListener('click', openSettings);
$('settings-close').addEventListener('click', closeSettings);
$('settings-done').addEventListener('click', closeSettings);

$('btn-clear-cache').addEventListener('click', async () => {
  await clearCache(false);
  $('settings-modal').classList.add('hidden');
});

$('btn-clear-all').addEventListener('click', async () => {
  await clearCache(true);
  $('settings-modal').classList.add('hidden');
});

$('btn-choose').addEventListener('click', async () => {
  const res = await api.chooseFolder();
  if (res.ok) {
    $('out-dir').value = res.dir;
    toast(t('settings.folderChanged'), 'ok');
  }
});

$('auto-sniff').addEventListener('change', async (e) => {
  await api.setSettings({ autoSniff: e.target.checked });
});

$('adblock-toggle').addEventListener('change', async (e) => {
  await api.setSettings({ adblock: e.target.checked });
  if (currentSettings) currentSettings.adblock = e.target.checked;
  try {
    const state = await api.adblockState();
    renderAdblock(state);
  } catch { /* ignore */ }
});

$('split-rec').addEventListener('change', async (e) => {
  await api.setSettings({ splitRecordings: e.target.checked });
  splitEnabled = e.target.checked;
  renderSplitToggle();
});

if (autoStopRec) autoStopRec.addEventListener('change', async (e) => {
  if (currentSettings) currentSettings.recordAutoStop = e.target.checked;
  try { await api.setSettings({ recordAutoStop: e.target.checked }); } catch { /* ignore */ }
});

if (silenceStopSelect) silenceStopSelect.addEventListener('change', async (e) => {
  const value = Number(e.target.value) || 0;
  if (currentSettings) currentSettings.recordSilenceStop = value;
  try { await api.setSettings({ recordSilenceStop: value }); } catch { /* ignore */ }
});

$('auto-clean').addEventListener('change', async (e) => {
  if (!currentSettings) return;
  currentSettings.autoCleanPlayer = e.target.checked;
  await api.setSettings({ autoCleanPlayer: e.target.checked });
  renderAutoCleanUI();
  if (e.target.checked) autoCleanAfterSettings = true;
  else {
    autoCleanAfterSettings = false;
    clearAutoCleanTimers();
  }
});

$('record-history').addEventListener('change', async (e) => {
  if (currentSettings) currentSettings.recordHistory = e.target.checked;
  await api.setSettings({ recordHistory: e.target.checked });
  toast(t(e.target.checked ? 'settings.historyOn' : 'settings.historyOff'), 'ok');
});

$('history-retention').addEventListener('change', async (e) => {
  const days = Number(e.target.value) || 0;
  if (currentSettings) currentSettings.historyRetentionDays = days;
  await api.setSettings({ historyRetentionDays: days });
  toast(t('settings.historyPruned'), 'ok');
});

$('hardware-acceleration').addEventListener('change', async (e) => {
  if (currentSettings) currentSettings.hardwareAcceleration = e.target.checked;
  await api.setSettings({ hardwareAcceleration: e.target.checked });
  toast(t('settings.restartRequired'), 'ok', { duration: 10000 });
});

$('btn-exclude-site').addEventListener('click', () => {
  if (!currentSettings) return;
  const site = currentSiteKey();
  if (!site) return;
  const excluded = Array.isArray(currentSettings.autoCleanExcluded) ? currentSettings.autoCleanExcluded : [];
  if (excluded.includes(site)) return;
  changeAutoExcluded(site, true);
});

$('btn-clear-blocked').addEventListener('click', async () => {
  await api.setSettings({ blockedHosts: [] });
  if (currentSettings) currentSettings.blockedHosts = [];
  renderBlockedSitesUI();
  toast(t('settings.blockedCleared'), 'ok');
});

if (btnLanguage) {
  btnLanguage.addEventListener('click', async () => {
    const lang = currentLang === 'ar' ? 'en' : 'ar';
    try { await api.setSettings({ lang }); } catch { /* ignore */ }
    applyUiLanguage(lang);
    for (const g of groups.values()) updateGroupMeta(g);
    const name = t(lang === 'ar' ? 'settings.lang.ar' : 'settings.lang.en');
    toast(t('settings.languageToast', { name }), 'ok');
  });
}

$('language-select').addEventListener('change', async (e) => {
  const lang = e.target.value === 'ar' ? 'ar' : 'en';
  await api.setSettings({ lang });
  applyUiLanguage(lang);
  for (const g of groups.values()) updateGroupMeta(g);
  toast(t('settings.languageToast', { name: t(lang === 'ar' ? 'settings.lang.ar' : 'settings.lang.en') }), 'ok');
});

btnFolder.addEventListener('click', () => api.openFolder(null));

/* ------------------------------- History ------------------------------- */

async function renderHistory() {
  const list = await api.history();
  const box = $('history-list');
  box.innerHTML = '';
  if (!list.length) {
    const p = document.createElement('p');
    p.style.color = '#8b9cb3';
    p.style.fontSize = '12px';
    p.textContent = t('history.empty');
    box.appendChild(p);
    return;
  }
  for (const item of list) {
    const row = document.createElement('div');
    row.className = 'history-item';
    const name = document.createElement('span');
    name.textContent = item.filename;
    name.title = item.title && item.title !== item.filename ? `${item.title}\n${item.path}` : item.path;
    const when = document.createElement('small');
    when.textContent = new Date(item.at).toLocaleDateString('ar');
    const btn = document.createElement('button');
    btn.className = 'ghost-btn';
    btn.textContent = t('common.open');
    btn.addEventListener('click', () => api.openFolder(item.path));
    row.append(name, when, btn);
    box.appendChild(row);
  }
}

$('btn-history').addEventListener('click', async () => {
  settingsModal.classList.add('hidden');
  historyModal.classList.remove('hidden');
  await renderHistory();
});
$('history-close').addEventListener('click', () => historyModal.classList.add('hidden'));
$('history-clear').addEventListener('click', async () => {
  await api.clearHistory();
  await renderHistory();
});
$('history-open-folder').addEventListener('click', () => {
  api.openFolder(null);
  historyModal.classList.add('hidden');
});

/* ------------------------------- User guide ------------------------------- */

let guideReturnFocus = null;

function openGuide() {
  if (!guideModal) return;
  closeContinueWatching();
  guideReturnFocus = document.activeElement;
  guideModal.classList.remove('hidden');
  const body = guideModal.querySelector('.guide-body');
  if (body) body.scrollTop = 0;
  const close = $('guide-close');
  if (close) close.focus();
}

function closeGuide() {
  if (!guideModal) return;
  guideModal.classList.add('hidden');
  if (guideReturnFocus && guideReturnFocus.isConnected) guideReturnFocus.focus();
  guideReturnFocus = null;
}

function toggleGuide() {
  if (confirmOpen) return;
  if (guideModal && !guideModal.classList.contains('hidden')) closeGuide();
  else openGuide();
}

$('btn-help').addEventListener('click', openGuide);
$('empty-guide').addEventListener('click', openGuide);
$('guide-close').addEventListener('click', closeGuide);
$('guide-done').addEventListener('click', closeGuide);
api.onGuideToggle(toggleGuide);

/* ------------------------------- Global events ------------------------------- */

api.onNavOpen((url) => navigate(url));
api.onGuestCrashed((info) => {
  const crashId = info && typeof info === 'object' ? info.id : null;
  const target = crashId == null ? null : tabs.find((tab) => {
    if (!tab.view) return false;
    try { return tab.view.getWebContentsId() === crashId; } catch { return false; }
  });
  if (!target) return;
  if (target === activeTab) toast(t('page.stopped'), 'err');
  target.loading = true;
  try { target.view.reload(); } catch { /* ignore */ }
});

document.addEventListener('keydown', (e) => {
  if (confirmOpen) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeConfirm(false);
    } else if (e.key === 'Tab') {
      if (e.shiftKey && document.activeElement === confirmCancel) {
        e.preventDefault();
        confirmAccept.focus();
      } else if (!e.shiftKey && document.activeElement === confirmAccept) {
        e.preventDefault();
        confirmCancel.focus();
      }
    }
    return;
  }
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'l') { e.preventDefault(); address.focus(); address.select(); }
  if (mod && e.key.toLowerCase() === 'r') { e.preventDefault(); api.allowNavigation(); view.reload(); }
  if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); toggleBookmark(); }
  if (mod && e.shiftKey && e.key.toLowerCase() === 'r') {
    e.preventDefault();
    api.allowNavigation();
    view.reloadIgnoringCache();
    toast(t('nav.hardReloadToast'));
  }
  if (mod && e.shiftKey && (e.key === 'Delete' || e.key === 'Backspace')) {
    e.preventDefault();
    clearCache(false);
  }
  if (e.key === 'Escape') {
    closeDrawer();
    closeSettings();
    historyModal.classList.add('hidden');
    closeBrowseHistory();
    closeContinueWatching();
    $('bookmarks-modal').classList.add('hidden');
    closeGuide();
  }
});

/* ------------------------------- Updates ------------------------------- */

const updateBar = $('update-bar');
const updateText = $('update-text');
const updateProgress = $('update-progress');
const updateProgressFill = $('update-progress-fill');
const updateDownloadBtn = $('update-download');
const updateOpenBtn = $('update-open');
const updateDismissBtn = $('update-dismiss');
const updateStatusEl = $('update-status');
const updateCheckBtn = $('update-check-btn');
const updateDownloadSettingsBtn = $('update-download-btn');
const updateOpenSettingsBtn = $('update-open-btn');
const updateAutoCheckbox = $('update-auto');

let updateUi = null;
let dismissedUpdateVersion = '';

function updateAutoEnabled() {
  return !currentSettings || currentSettings.updateCheck !== false;
}

function applyUpdateState(next, notify) {
  const previous = updateUi;
  updateUi = next || null;
  if (notify && previous && next) {
    if (previous.status === 'downloading' && next.status === 'downloaded') {
      const file = next.download && next.download.path;
      toast(t('update.downloadedToast'), 'ok', {
        actionLabel: t('common.openFolder'),
        onAction: () => { if (file) api.openFolder(file); },
      });
    } else if (previous.status === 'downloading' && next.status === 'available' && next.downloadError) {
      toast(t('update.downloadFailed'), 'err');
    }
  }
  renderUpdateUi();
}

function renderUpdateUi() {
  if (!updateBar) return;
  const state = updateUi;
  const latest = state && state.available && state.latest ? state.latest : null;
  const version = latest ? latest.version : '';
  const downloading = Boolean(state && state.status === 'downloading');
  const downloaded = Boolean(state && state.status === 'downloaded' && state.download && state.download.path);
  const percent = state && state.download ? Math.max(0, Math.min(100, Number(state.download.percent) || 0)) : 0;
  const asset = latest ? latest.asset : null;
  const releaseUrl = latest ? latest.htmlUrl : '';
  const showBar = Boolean(latest && dismissedUpdateVersion !== version);

  updateBar.classList.toggle('hidden', !showBar);
  if (showBar) {
    let message = t('update.available', { version });
    if (downloading) message = state.download && state.download.total
      ? t('update.downloading', { version, percent: Math.round(percent) })
      : t('update.downloadingNoPercent', { version });
    else if (downloaded) message = t('update.downloaded', { version });
    else if (state.downloadError) message = t('update.downloadFailedAvailable', { version });
    updateText.textContent = message;

    updateProgress.classList.toggle('hidden', !downloading);
    updateProgressFill.style.width = `${percent}%`;

    const canGet = Boolean(asset || releaseUrl);
    const showDownload = Boolean(state.status === 'available' && canGet);
    updateDownloadBtn.classList.toggle('hidden', !showDownload);
    if (showDownload) {
      updateDownloadBtn.textContent = asset
        ? (state.downloadError ? t('update.retry') : t('update.download'))
        : t('update.openRelease');
    }
    updateOpenBtn.classList.toggle('hidden', !downloaded);
  }

  if (updateStatusEl) {
    let message = '';
    let tone = '';
    if (!state) {
      message = t('update.notChecked');
    } else if (state.status === 'checking') {
      message = t('update.checking');
    } else if (state.status === 'up-to-date') {
      message = t('update.upToDate');
    } else if (state.status === 'error') {
      message = t('update.checkFailed');
      tone = 'error';
    } else if (state.status === 'idle') {
      message = updateAutoEnabled() ? t('update.notChecked') : t('update.autoOff');
    } else if (state.status === 'downloaded') {
      message = t('update.downloadedSettings', { version });
      tone = 'available';
    } else if (state.status === 'downloading') {
      message = state.download && state.download.total
        ? t('update.downloading', { version, percent: Math.round(percent) })
        : t('update.downloadingNoPercent', { version });
      tone = 'available';
    } else if (state.status === 'available') {
      if (state.downloadError) {
        message = t('update.downloadFailedAvailable', { version });
        tone = 'error';
      } else {
        message = t('update.available', { version });
        tone = 'available';
      }
    }
    updateStatusEl.textContent = message;
    updateStatusEl.classList.toggle('error', tone === 'error');
    updateStatusEl.classList.toggle('available', tone === 'available');
  }

  const checking = Boolean(state && state.status === 'checking');
  const showCheck = !state || ['idle', 'checking', 'up-to-date', 'error'].includes(state.status);
  if (updateCheckBtn) {
    updateCheckBtn.classList.toggle('hidden', !showCheck);
    updateCheckBtn.disabled = checking;
    updateCheckBtn.textContent = checking ? t('update.checkingButton') : t('settings.checkUpdates');
  }
  const canGet = Boolean(latest && (asset || releaseUrl));
  const showSettingsDownload = Boolean(state && state.status === 'available' && canGet);
  if (updateDownloadSettingsBtn) {
    updateDownloadSettingsBtn.classList.toggle('hidden', !showSettingsDownload);
    if (showSettingsDownload) {
      updateDownloadSettingsBtn.textContent = asset
        ? (state.downloadError ? t('update.retry') : t('update.download'))
        : t('update.openRelease');
    }
  }
  if (updateOpenSettingsBtn) updateOpenSettingsBtn.classList.toggle('hidden', !downloaded);
  if (updateAutoCheckbox) updateAutoCheckbox.checked = updateAutoEnabled();
}

async function runUpdateCheck() {
  if (updateUi && updateUi.status === 'checking') return;
  try {
    await api.checkForUpdates();
  } catch {
    toast(t('update.checkFailed'), 'err');
  }
}

function startUpdateDownload() {
  if (!updateUi || !updateUi.available || !updateUi.latest) return;
  if (updateUi.status !== 'available') return;
  const latest = updateUi.latest;
  if (!latest.asset) {
    if (latest.htmlUrl) api.openExternal(latest.htmlUrl);
    return;
  }
  dismissedUpdateVersion = '';
  api.downloadUpdate().catch(() => {
    toast(t('update.downloadFailed'), 'err');
  });
  renderUpdateUi();
}

function showUpdateFile() {
  if (updateUi && updateUi.download && updateUi.download.path) {
    api.openFolder(updateUi.download.path);
  }
}

async function initUpdateUi() {
  if (updateAutoCheckbox) updateAutoCheckbox.checked = updateAutoEnabled();
  renderUpdateUi();
  try {
    const state = await api.getUpdateState();
    if (!updateUi) applyUpdateState(state, false);
    else renderUpdateUi();
  } catch { /* ignore */ }
}

api.onUpdateState((state) => applyUpdateState(state, true));
window.addEventListener('dave:language', () => renderUpdateUi());

if (updateDownloadBtn) updateDownloadBtn.addEventListener('click', startUpdateDownload);
if (updateOpenBtn) updateOpenBtn.addEventListener('click', showUpdateFile);
if (updateDismissBtn) updateDismissBtn.addEventListener('click', () => {
  if (updateUi && updateUi.latest) dismissedUpdateVersion = updateUi.latest.version;
  renderUpdateUi();
});
if (updateCheckBtn) updateCheckBtn.addEventListener('click', runUpdateCheck);
if (updateDownloadSettingsBtn) updateDownloadSettingsBtn.addEventListener('click', startUpdateDownload);
if (updateOpenSettingsBtn) updateOpenSettingsBtn.addEventListener('click', showUpdateFile);
if (updateAutoCheckbox) updateAutoCheckbox.addEventListener('change', async () => {
  const enabled = updateAutoCheckbox.checked;
  if (currentSettings) currentSettings.updateCheck = enabled;
  try { await api.setSettings({ updateCheck: enabled }); } catch { /* ignore */ }
  if (enabled && (!updateUi || ['idle', 'up-to-date', 'error'].includes(updateUi.status))) {
    api.checkForUpdates().catch(() => {});
  }
  renderUpdateUi();
});

/* ------------------------------- Tor ------------------------------- */

function torErrorKey(code) {
  switch (String(code || '')) {
    case 'missing': return 'tor.error.missing';
    case 'spawn': return 'tor.error.spawn';
    case 'exit': return 'tor.error.exit';
    case 'timeout': return 'tor.error.timeout';
    case 'port': return 'tor.error.port';
    case 'proxy': return 'tor.error.proxy';
    case 'data': return 'tor.error.data';
    default: return 'tor.error.failed';
  }
}

function torStatusTextFor(state, compact = false) {
  const st = state && state.state;
  if (st === 'connected') return t('tor.statusConnected');
  if (st === 'error') return compact ? t('tor.statusError') : t(torErrorKey(state.errorCode));
  if (st === 'connecting') {
    const percent = Math.round(Number(state.progress) || 0);
    return percent > 0 ? t('tor.statusConnecting', { percent }) : t('tor.statusStarting');
  }
  if (st === 'starting') return t('tor.statusStarting');
  if (st === 'stopping') return t('tor.statusStopping');
  return t('tor.statusOff');
}

function torDotClass(state) {
  if (!state) return 'off';
  if (state.state === 'connected') return 'connected';
  if (state.state === 'error') return 'error';
  if (state.state === 'starting' || state.state === 'connecting' || state.state === 'stopping') return 'connecting';
  return 'off';
}

function setTorDot(el, cls) {
  if (!el) return;
  el.classList.remove('off', 'connected', 'connecting', 'error');
  el.classList.add(cls);
}

function torStartupSettled(state) {
  return Boolean(state && (state.state === 'connected' || (!state.enabled && state.state === 'off')));
}

function torHasRemoteTabs() {
  return tabs.some((tab) => {
    if (!tab || !tab.view) return false;
    let url = tab.url || '';
    try { url = typeof tab.view.getURL === 'function' ? tab.view.getURL() : url; } catch { /* ignore */ }
    return /^https?:/i.test(String(url || ''));
  });
}

function reloadTorTabs() {
  try { api.allowNavigation(); } catch { /* ignore */ }
  for (const tab of tabs) {
    if (!tab || !tab.view) continue;
    let url = tab.url || '';
    try { url = typeof tab.view.getURL === 'function' ? tab.view.getURL() : url; } catch { /* ignore */ }
    if (!/^https?:/i.test(String(url || ''))) continue;
    try { tab.view.reload(); } catch { /* ignore */ }
  }
}

function notifyTorConnected() {
  if (torHasRemoteTabs()) {
    toast(t('tor.connectedToast'), 'ok', {
      actionLabel: t('tor.reloadPages'),
      onAction: reloadTorTabs,
      duration: 8000,
    });
  } else {
    toast(t('tor.connectedToast'), 'ok');
  }
}

function renderTorUi() {
  const state = torUi;
  if (btnTor) {
    btnTor.classList.toggle('hidden', !state.enabled);
    btnTor.classList.remove('connected', 'connecting', 'error');
    if (state.enabled) {
      const cls = torDotClass(state);
      if (cls === 'connecting') btnTor.classList.add('connecting');
      else if (cls !== 'off') btnTor.classList.add(cls);
      const status = torStatusTextFor(state, true);
      const title = t('tor.chipTitle', { status });
      btnTor.title = title;
      btnTor.setAttribute('aria-label', title);
      setTorDot(btnTorDot, cls);
    }
  }
  if (torToggle) {
    torToggle.checked = state.enabled;
    torToggle.disabled = state.state === 'stopping';
  }
  if (torStatusText) {
    torStatusText.textContent = torStatusTextFor(state);
    torStatusText.title = state.state === 'error' && state.errorDetail ? state.errorDetail : '';
  }
  setTorDot(torDot, torDotClass(state));
  if (torRetry) torRetry.classList.toggle('hidden', !(state.enabled && state.state === 'error'));
  if (torProgress) {
    const active = state.enabled && (state.state === 'starting' || state.state === 'connecting');
    torProgress.classList.toggle('hidden', !active);
    if (active) {
      const percent = Math.max(6, Math.min(100, Number(state.progress) || 0));
      if (torProgressFill) torProgressFill.style.width = `${percent}%`;
      torProgress.setAttribute('aria-valuenow', String(Math.round(Number(state.progress) || 0)));
    } else if (torProgressFill) {
      torProgressFill.style.width = '0%';
      torProgress.setAttribute('aria-valuenow', '0');
    }
  }
  if (torGateActive) renderTorGate();
}

function renderTorGate() {
  if (!torGate) return;
  if (!torGateActive) {
    torGate.classList.add('hidden');
    return;
  }
  const state = torUi;
  const mode = state.state === 'error' ? 'error' : state.state === 'stopping' ? 'stopping' : 'loading';
  torGate.classList.remove('hidden', 'loading', 'error', 'stopping');
  torGate.classList.add(mode);
  let title = t('tor.gateTitle');
  let text = t('tor.gateHint');
  let showProgress = true;
  let showRetry = false;
  let showOff = true;
  if (mode === 'error') {
    title = t('tor.gateErrorTitle');
    text = `${torStatusTextFor(state)} ${t('tor.errorAction')}`;
    showProgress = false;
    showRetry = true;
  } else if (mode === 'stopping') {
    title = t('tor.statusStopping');
    text = t('tor.gateStoppingHint');
    showProgress = false;
    showOff = false;
  }
  if (torGateTitle) torGateTitle.textContent = title;
  if (torGateText) torGateText.textContent = text;
  if (torGateProgress) {
    torGateProgress.classList.toggle('hidden', !showProgress);
    if (showProgress) {
      const percent = Math.max(6, Math.min(100, Number(state.progress) || 0));
      if (torGateProgressFill) torGateProgressFill.style.width = `${percent}%`;
      torGateProgress.setAttribute('aria-valuenow', String(Math.round(Number(state.progress) || 0)));
    } else if (torGateProgressFill) {
      torGateProgressFill.style.width = '0%';
    }
  }
  if (torGateRetry) torGateRetry.classList.toggle('hidden', !showRetry);
  if (torGateOff) torGateOff.classList.toggle('hidden', !showOff);
  torGate.setAttribute('aria-busy', mode === 'loading' ? 'true' : 'false');
}

function showTorGate() {
  if (!torGate) return;
  if (torGateActive) return;
  torGateActive = true;
  try { document.getElementById('app').inert = true; } catch { /* ignore */ }
  renderTorGate();
  const focusTarget = torGate.classList.contains('error') ? torGateRetry : torGateOff;
  try { if (focusTarget && !focusTarget.classList.contains('hidden')) focusTarget.focus(); } catch { /* ignore */ }
}

function finishTorGate() {
  if (!torGateActive) return;
  torGateActive = false;
  if (torGate) torGate.classList.add('hidden');
  try { document.getElementById('app').inert = false; } catch { /* ignore */ }
  const resolve = torGateResolve;
  torGateResolve = null;
  if (resolve) resolve();
}

function waitForTorGate() {
  return new Promise((resolve) => {
    if (!torGate) { resolve(); return; }
    torGateResolve = resolve;
    showTorGate();
  });
}

function handleTorStatus(raw, options = {}) {
  if (!raw || typeof raw !== 'object') return;
  const hasSeq = raw.seq !== undefined && raw.seq !== null && Number.isFinite(Number(raw.seq));
  const seq = hasSeq ? Number(raw.seq) : null;
  if (seq !== null && seq < torUiSeq) return;
  if (seq !== null) torUiSeq = seq;
  const previous = torUi;
  const hadUi = torUiKnown;
  const state = torStateNames.includes(String(raw.state)) ? String(raw.state) : 'off';
  torUi = {
    enabled: raw.enabled === true,
    state,
    progress: Math.max(0, Math.min(100, Number(raw.progress) || 0)),
    errorCode: String(raw.errorCode || ''),
    errorDetail: String(raw.errorDetail || ''),
    seq: seq === null ? torUiSeq : seq,
  };
  torUiKnown = true;
  if (currentSettings) currentSettings.torEnabled = torUi.enabled;
  renderTorUi();
  if (torGateActive) {
    if (torUi.state === 'connected' && torUi.enabled) {
      finishTorGate();
      notifyTorConnected();
    } else if (!torUi.enabled && torUi.state === 'off') {
      finishTorGate();
      toast(t('tor.disabledToast'), 'ok');
    } else {
      renderTorGate();
    }
    return;
  }
  if (options.initial || !hadUi) return;
  if (previous.state !== 'connected' && torUi.state === 'connected' && torUi.enabled) {
    notifyTorConnected();
  } else if (previous.state !== 'error' && torUi.state === 'error' && torUi.enabled) {
    toast(torStatusTextFor(torUi), 'err');
  } else if (previous.state !== 'off' && !torUi.enabled && torUi.state === 'off') {
    toast(t('tor.disabledToast'), 'ok');
  }
}

async function refreshTorStatus() {
  try {
    const status = await api.torStatus();
    if (status) handleTorStatus(status, { initial: true });
  } catch { /* ignore */ }
}

if (btnTor) btnTor.addEventListener('click', async () => {
  if (torGateActive) return;
  await openSettings();
  const section = $('tor-section');
  if (section) { try { section.scrollIntoView({ block: 'nearest' }); } catch { /* ignore */ } }
  if (torToggle) { try { torToggle.focus(); } catch { /* ignore */ } }
});

if (torToggle) torToggle.addEventListener('change', async () => {
  const wanted = torToggle.checked;
  if (currentSettings) currentSettings.torEnabled = wanted;
  try {
    await api.setSettings({ torEnabled: wanted });
  } catch {
    if (currentSettings) currentSettings.torEnabled = !wanted;
    torToggle.checked = !wanted;
    toast(t('tor.switchFailed'), 'err');
    return;
  }
  await refreshTorStatus();
});

if (torRetry) torRetry.addEventListener('click', async () => {
  torRetry.disabled = true;
  try {
    await api.retryTor();
  } catch {
    toast(t('tor.switchFailed'), 'err');
  } finally {
    torRetry.disabled = false;
  }
  await refreshTorStatus();
});

if (torGateRetry) torGateRetry.addEventListener('click', async () => {
  torGateRetry.disabled = true;
  try {
    await api.retryTor();
  } catch {
    toast(t('tor.switchFailed'), 'err');
  } finally {
    torGateRetry.disabled = false;
  }
  await refreshTorStatus();
});

if (torGateOff) torGateOff.addEventListener('click', async () => {
  torGateOff.disabled = true;
  try {
    await api.setSettings({ torEnabled: false });
  } catch {
    torGateOff.disabled = false;
    toast(t('tor.switchFailed'), 'err');
  }
  await refreshTorStatus();
});

window.addEventListener('dave:language', () => {
  renderTorUi();
});

renderTorUi();

/* ------------------------------- Init ------------------------------- */

(async function init() {
  try {
    const settings = await api.getSettings();
    currentSettings = settings;
    appVersion = settings.version || '';
    if (settings.lang === 'ar') applyUiLanguage('ar'); else applyUiLanguage('en');
    const versionEl = $('brand-version');
    if (versionEl) { versionEl.textContent = 'v' + appVersion; versionEl.title = t('settings.version') + ' ' + appVersion; }
    applyTitle('');
  } catch { /* ignore */ }
  // Tor (when enabled) must be connected before tabs start loading. A failing
  // tunnel leaves the session proxy fail-closed, so restored tabs could only
  // show network errors until the user retries or turns Tor off.
  try { api.onTorStatus((status) => handleTorStatus(status)); } catch { /* ignore */ }
  try {
    const status = await api.torStatus();
    if (status) handleTorStatus(status, { initial: true });
  } catch { /* ignore */ }
  if (currentSettings && currentSettings.torEnabled && (!torUiKnown || !torStartupSettled(torUi))) {
    await waitForTorGate();
  }
  try { playerToken = await api.playerToken(); } catch { /* ignore */ }
  try {
    bookmarks = await api.bookmarks();
    renderBookmarksBar();
  } catch { /* ignore */ }
  try {
    await restoreTabs();
  } catch {
    sessionReady = true;
    if (!tabs.length) addTab(START_URL, { activate: true, after: null });
    else if (!activeTab) activateTab(tabs[0], { focusView: false });
  }
  try {
    const list = await api.getStreams();
    list.forEach(addStream);
  } catch { /* ignore */ }
  try {
    const jobs = await api.activeDownloads();
    if (Array.isArray(jobs)) jobs.forEach((job) => applyDownloadEvent(job, true));
  } catch { /* ignore */ }
  await initUpdateUi();
  if (!tabs.length) addTab(START_URL, { activate: true, after: null });
  if (activeTab) syncActiveTabUi();
  else syncNav();
})();
