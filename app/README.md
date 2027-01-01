# DAVE — technical guide

Electron desktop app around **yt-dlp** and **ffmpeg**; no runtime dev dependencies.

License: GPL-3.0-or-later (see ../LICENSE). Maintainer contact: bghub@balnaimi.com.

## Runtime

- Electron **45.5.0** (castLabs, Widevine-ready), Chromium 156, Node 24 (bundled runtime).
- Node/npm are used for build and development only.
- Browser language preference is supplied by `AppRun` (`LANGUAGE=ar:en`) for a consistent web identity; the UI
  language is independent (toolbar EN/AR button or Settings → Language, stored in `settings.lang`, default `en`).
- Desktop only: Linux x86_64. Minimum window 1240×720, fixed desktop layout without responsive/mobile breakpoints.

## Main process (`src/main.js`)

- Single window with a tab strip. Each loaded tab is a dynamically created `<webview>`
  using the shared partition `persist:blob-video`. Only the active tab carries
  `id="view"` and the `.active` class; other loaded tabs are visibility-hidden.
  A restored background tab has no webview until it is selected.
- Link detection via `session.webRequest`; deduped stream records; HLS master variants hidden. Streams
  keep the initiating frame URL; cards show that host when it differs from the page host, and the player,
  format lookup and download use it as the Referer.
- HLS playlist URLs are compared after dropping ephemeral auth query parameters, scoped per page, so
  token-refreshed playlists and their child variants collapse into one card. Playlist inspection tries
  the browser identity with a Chrome fallback and referer/origin/bare profiles with browsing cookies.
  It also resolves `#EXT-X-MEDIA` audio/subtitle URIs and hides those child playlists behind the
  master, so an audio-only rendition is never offered as a separate Watch clean card.
- Clean viewing: each video card's watch action is the primary action, and a ready notification opens the
  best stream on the current page. Auto-clean (`settings.autoCleanPlayer`, off by default) opens detected
  videos in the clean player after a short settle delay; `settings.autoCleanExcluded` keeps per-site
  exceptions. Stream re-detection and page reloads also trigger the auto-clean decision.
  The player URL carries `sid` (the stream id), so the renderer marks the matching card while its video
  is open: the button becomes green with a check and the `card.watchingClean` label, and is disabled.
  Returning to the source page, or switching to a tab that is not playing, restores `card.watchClean`.
  Older player URLs and Continue watching entries are matched by media URL.
- Playback protection: page pop-ups are denied and remembered (optional Open action), and page-initiated
  main-frame navigations and redirects to other sites are blocked while a video stream is armed
  (`mediaGuards`, one entry per guest webContents). DAVE's own toolbar navigation uses an explicit allow token; media, same-site transitions
  and human-verification URLs pass. Hosts learned from blocked pop-ups/redirects are stored in
  `settings.blockedHosts`; the toolbar protection counter combines ads, pop-ups and redirects.
- Page-level fallback: when a guest page has a `<video>` element and no directly usable video request
  was sniffed, yt-dlp extracts formats from the page URL and a synthetic `page` stream card is added.
  Same-host audio files (interface sounds) are hidden when that succeeds.
- Custom privileged scheme `bvmedia://` proxy for media (token-gated, cookie copying, browser identity
  with Chrome fallback, and referer/origin/bare header profiles). The clean player's HLS and DASH
  requests are routed through it by Shaka Player. The winning profile for a server+referer identity is
  remembered in memory and tried first on later requests; a failure still falls back through the
  remaining profiles and updates the cache.
- Ad blocking engine: `@ghostery/adblocker`; never blocks media URLs or verification infrastructure.
  Anti-ad-blocker overlays are removed in the renderer and scrolling is restored while the same engine
  keeps blocking ads and trackers. There is no site-allow path.
- Widevine CDM is initialized through Electron's `components` API before the window opens when Tor is
  off; a copy of the bundled CDM is installed as an offline fallback. With Tor on at launch,
  `--disable-component-update` is added before Chromium starts and the component updater stays disabled
  while Tor is on, so Widevine component traffic cannot bypass Tor. The bundled CDM is used instead.
- Tor connection: optional `settings.torEnabled`. The official Tor Expert Bundle 16.0.4 (tor 0.4.9.18)
  is fetched into `resources/bin/tor-bundle` by `scripts/fetch-deps.sh`; only the client, bundled
  libraries, geoip files and license texts are shipped. The main process stores Tor state in
  `app.getPath('userData')/tor`, passes an empty config to both `--defaults-torrc` and `-f` so no system
  or user torrc is read, listens on a random loopback SOCKS port, enables `ClientOnly`, and passes
  `__OwningControllerProcess` with DAVE's PID so Tor exits if DAVE disappears. Bootstrap progress is
  parsed from Tor's log; a 120-second timeout and early exits become an error state. Tor failures stay
  fail-closed.
- Tor routing: the browser partition, the `bv-proxy` media session and `defaultSession` receive
  `socks5://127.0.0.1:<port>` and `closeAllConnections`; update checks use `net.fetch` through
  `defaultSession`; `baseArgs()` adds `--proxy socks5h://127.0.0.1:<port>` for every yt-dlp call. A
  `torProxySwitching` guard cancels new page requests (the existing adblock `onBeforeRequest` hook is
  reused for the browser partition) and short-circuits update fetches, playlist inspection and the media
  proxy while the proxy changes. Every WebContents gets
  `setWebRTCIPHandlingPolicy('disable_non_proxied_udp')` while Tor is on and `default` when it is off.
  Enabling or disabling Tor pauses network-active download jobs because yt-dlp runs in separate
  processes; the user resumes them when Tor is ready.
- Tor startup and UI: with Tor enabled at launch, the proxy is installed before the window is created and
  the auto update check is delayed until Tor connects. The renderer shows a Tor gate and does not restore
  tabs until the connection is ready (or the user turns Tor off); the gate offers Retry and Turn off on
  failure. The toolbar has a Tor status chip and Settings has the toggle, progress, status and Retry.
  Successful reconnects offer a Reload pages action for tabs that were open before Tor was enabled.
- Downloads: bundled `yt-dlp` + `ffmpeg`; sequential names (`video01.mp4`), temp folders, progress events.
  yt-dlp runs with the bundled Electron binary as its Node JS runtime (`ELECTRON_RUN_AS_NODE=1`), so no
  separate JS runtime is needed on the system.
- Recording: page-side `MediaRecorder` audio arrives as `bv-rec-*` downloads.
  - Converted with ffmpeg to `webm` (remux + duration), `mp3` (320k), `m4a` (AAC 256k), `wav`.
  - Optional split at source-switch boundaries via `record:split` (`-ss` after `-i`, then stream copy).
  - Sidecar `*.segments.json` stores boundaries.
  - The recording remembers its source tab: switching tabs keeps it running and Stop targets that tab.
    Closing the recording tab stops the recording with a notice.
  - Automatic stop is renderer-driven. The page hook exposes the number of active captured media and
    its silence duration. Recording ends 10 seconds after captured media stops playing
    (`settings.recordAutoStop`, on by default) or after the optional `settings.recordSilenceStop`
    timeout (0, 10, 30 or 60 seconds). A toast names the reason, then conversion proceeds normally.
- Localisation: `require('./ui/locales.js')`; `t(key)` for context menus and dialogs, selected by `settings.lang`.
- Tabs and session restore: the renderer creates one webview per loaded tab and
  sends its URLs, titles and active index to the main process, which validates
  and writes `tabs.json` in the profile (at most 50 tabs, http(s) and a
  `dave:start` marker only). A 250 ms debounce covers normal changes and a
  synchronous `tabs:save-sync` flush covers window close. Restoring creates
  lightweight tab objects for every saved entry but only activates the saved
  active tab; background tabs load on first selection.
- Tab shortcuts are intercepted in `before-input-event` for both the main window
  and guest webContents: Ctrl+T, Ctrl+W, Ctrl+Tab/Ctrl+Shift+Tab and Ctrl+1…9.
  A link context-menu action sends an `open` tab command. The renderer handles
  these commands through the same path as the tab strip buttons.
- Hardware acceleration: `settings.hardwareAcceleration` (default on) is read from the profile before the
  `ready` event calls `app.disableHardwareAcceleration()`, so turning it off applies on the next launch.
  `settings:get` reports `gpu.videoDecode`/`gpu.gpuCompositing` from `app.getGPUFeatureStatus()` for the
  Settings status row. The UI test persists the switch; `--smoke` reports the decoder status.

## UI (`src/ui/`)

- `index.html`, `styles.css`, `renderer.js` — desktop layout with an inline SVG icon sprite, the new brand
  icon and the tab strip.
- `locales.js` — English (source) + Arabic dictionaries. **The only file containing Arabic.**
- `i18n.js` — `t(key, vars)`, `DAVE_SET_LANG(lang)`, static DOM translator (`data-i18n*`), language event.
- `start.html` and `player.html` include the same locale files; the renderer injects the current language into every loaded webview.
- The toolbar language button toggles `settings.lang` immediately.
- The built-in user guide is a bilingual, scrollable modal. It opens from the toolbar help button, the
  empty Video links sidebar, or F1. F1 is intercepted in every webContents `before-input-event`, so it also
  works while the embedded page has keyboard focus.
- Video cards are sorted newest-first. The newest card is marked Latest; older cards from the same page
  are hidden behind a Show earlier links toggle. When the clean player loads, the renderer focuses the
  webview so its keyboard shortcuts work without clicking the video first.
- Design tokens are CSS variables in `styles.css`; icons use `<svg class="ic"><use href="#i-..."/></svg>`.
- RTL support uses logical CSS properties (`padding-inline`, `border-inline-end`, ...).
- Recording runs in the page: `REC_START` mixes captured `<audio>`/`<video>` streams through an
  `AnalyserNode` and exposes active/silence status; the renderer's watch timer ends the recording
  automatically and reports the reason. Settings exposes the automatic-stop and silence controls.
- Tor UI lives in the toolbar (`btn-tor`), the Settings → Tor connection section, and the full-window
  gate outside `#app`. The gate makes the app inert until it resolves. Tor state arrives through the
  `tor:status` event; the renderer uses a sequence number to ignore stale status replies and keeps the
  settings checkbox, status text, progress bar, toolbar chip and gate in sync.

## Build

```bash
npm ci
../scripts/fetch-electron.sh 45.5.0
../scripts/fetch-deps.sh
./build-appimage.sh
```

`fetch-electron.sh` replaces `node_modules/electron/dist` with the latest castLabs Widevine build.
`fetch-deps.sh` fetches yt-dlp, ffmpeg (stable branch build), the Tor Expert Bundle (SHA-256 verified) and
Widevine CDM; these binaries are not committed.

## Testing

```bash
./node_modules/electron/dist/electron --no-sandbox . --audit
./node_modules/electron/dist/electron --no-sandbox . --ui-test
./node_modules/electron/dist/electron --no-sandbox . --audio-group-test
./node_modules/electron/dist/electron --no-sandbox . --fullscreen-policy-test
./node_modules/electron/dist/electron --no-sandbox . --record-stop-test
./node_modules/electron/dist/electron --no-sandbox . --tor-test
```

`--audio-group-test` is a hidden-window sniff test: it loads a local HLS master with a separate audio
group and verifies that the audio-only playlist is folded under the master. It never shows a window,
so it can run without interrupting the desktop.

`--fullscreen-policy-test` checks the fullscreen permission decisions without creating a window:
website tabs and the clean player are allowed, while DAVE's own UI window is denied.

`--record-stop-test` drives the real recorder in a hidden main window with silent local audio. It
checks the default automatic stop after playback ends, changes the settings through the UI, and
checks the optional silence stop. The window never shows, so it can run without interrupting the
desktop.

`--tor-test` requires internet access and the bundled Tor files. It never shows a window: it drives
the startup gate, checks that tabs wait for Tor, verifies that the browser, media and app sessions use
the SOCKS proxy and reach a Tor exit (IsTor), checks yt-dlp arguments, WebRTC policies and remote DNS
resolution through a local mock SOCKS server, and then exercises disabling and re-enabling Tor from the
Settings UI. Its `TOR_TEST_RESULT` output includes pass/fail booleans for each check. Use a temporary
`XDG_CONFIG_HOME` so it does not touch a real DAVE profile.

`--audit` covers package/runtime, Widevine, sniffing, formats (including direct format URLs), downloads, ad blocking, pop-up
blocking, playback guard rules, the clean-watch label/controls, the active clean-player card and its return
to Watch clean, the in-app guide and its translations, the player
(HLS/DASH/disguised-TS/direct/error and engine selection), quality and audio menu selection, playback speed
and its persistence, picture-in-picture, media browser-identity and Chrome fallback, download pause/resume/persistence and automatic retry, HLS quality-variant dedupe, HLS alternate audio groups,
clean-player fullscreen, subtitle discovery and local subtitle loading, resume playback positions,
update checking and verified update downloads, browser user-agent stability, browsing history
recording/search/removal, themed confirmation dialogs, automatic anti-adblock bypass with no allow-ads prompt, latest-link
collapsing, player keyboard focus and seeking (including J/L), mouse-focused player buttons and native
video controls, square-video layout, profile caching, smart link refresh,
continue watching, per-video preferences, history privacy, GPU status, tabs, session saving and tab
shortcuts, proxy security, cookies, downloads UI, recording + split,
download history, settings persistence, and language switching (including the toolbar button).

Update checks use GitHub's latest-release API. Set `DAVE_UPDATE_FEED` to a local URL to test against a
mock release feed. Update files are written to the configured DAVE download folder, verified against the
asset's SHA-256 digest, and marked executable.

## Downloads

Each download runs through yt-dlp inside a `.bvtmp-<id>` folder in the output
folder. Pausing stops the process and keeps that folder; resuming and automatic
retries restart yt-dlp on the same folder so partial files are reused (with
HTTP Range requests when the server supports them). Unfinished jobs are stored
in `download-jobs.json` in the profile. Closing DAVE marks running jobs as
paused, and the Downloads panel restores them on the next launch. Cancel removes
the working folder. The `download.*` audit checks cover pause, resume,
persistence, automatic retry, and resume integrity.

## Clean-player state, engine and subtitles

The player talks to the main process through the `bvmedia://` scheme. `meta`
returns the saved position, subtitles collected for the page, playback speed and
per-video preferences; `position` saves or clears the position for a page/title
key. Positions live in `positions.json` in the profile. The player asks for a
saved position before autoplay, keeps the video paused, and offers Resume or
Start over. It reports the position every five seconds and on pause, and clears
it when the video ends. Position records also carry the source page, title,
stream URL, referrer and type. `watch:list`, `watch:remove` and `watch:clear`
power the Continue watching window; the list only includes records with at
least 10 seconds played and 10 seconds left, matching the player's resume rule.

Audio and subtitle choices are stored per video in `player-prefs.json` (max 500
records, 180-day TTL) by SHA-1 of the watch key. The token-gated
`bvmedia://prefs` POST route accepts `audio` and `subtitle` patches; `meta`
returns the saved preferences. Audio matching uses language, label, roles and
channels; subtitle matching uses label/language/kind, a page-subtitle URL, or
"off". An "off" preference is re-applied whenever the player adds or
auto-selects a text track so a late-loading track cannot turn subtitles back on.

The error screen's Retry calls `bvmedia://refresh`. That route validates the
source page, sends `player:refresh` to the main window and limits the wait to 90
seconds. The renderer navigates back to the source page, and once that page
requests a fresh stream the pending refresh opens the player with the original
watch key and `resume=1`. A toast tells the user to press play if the page does
not start the video by itself. Without a source page, Retry falls back to a
normal reload.

Adaptive playback uses **Shaka Player 5.4.0** without its UI bundle
(`src/ui/vendor/shaka-player.compiled.js`), so the player page keeps DAVE's own
controls, resume prompt and subtitle menu. Shaka handles both HLS and DASH;
direct files keep the native `<video>` source and proxy fallback. Shaka's
`bvmedia` scheme is registered with the bundled HTTP fetch plugin. A request
filter rewrites every HTTP(S) manifest, segment and license request through the
proxy, and a response filter restores the original URI so relative playlist and
MPD references still resolve. Some providers serve MPEG-TS HLS segments with an
`image/bmp` content type and a 58-byte BMP header; the response filter relabels
those HLS segments as `video/mp2t` so Shaka's TS parser accepts them. Fatal Shaka
errors map to the existing expired,
not-found, network, decode and stream-failure messages; a network failure
retries the page once with `direct=1` before giving up.

The **Playback** menu uses Shaka's `getVideoTracks`/`selectVideoTrack` and
`getAudioTracks`/`selectAudioTrack`. Choosing a manual resolution disables ABR;
choosing Auto re-enables it. Audio rows are de-duplicated by language, label and
roles, and the section is hidden unless there is more than one. Speeds are
limited to `[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]`; the value is saved as
`settings.playbackRate`, returned by the `meta` endpoint and written by the
token-gated `bvmedia://rate` endpoint. The PiP button is shown only when
`document.pictureInPictureEnabled` and `video.requestPictureInPicture` are
available; the same action is bound to **P**.

Subtitles come from HLS and DASH manifests (through Shaka's native text
displayer), `.vtt`/`.srt` requests made by the page, and subtitle formats
returned by yt-dlp page extraction. The player menu lists detected tracks,
including captions, and can load a local `.srt` or `.vtt` file without copying
it into the profile. The decoder handles UTF-8/UTF-16 and falls back to
Windows-1256, and SRT cues are converted to WebVTT in the player.

## Browsing history

The renderer reports the current page through `browsing:history-add` after
navigation with a short debounce. Entries are stored in `browsing-history.json`
in the profile, de-duplicated by URL, capped at 1000, and sorted by most recent
visit. The History window uses `browsing:history`, `browsing:history-remove`, and
`browsing:history-clear`. Ctrl+H is handled by the main-process
`before-input-event` hook and delivered as `history:toggle`, so it works from
the main window and the embedded page. `settings.recordHistory` (default true)
stops new records without deleting existing ones; `settings.historyRetentionDays`
is one of 0/7/30/90/365 and prunes older entries the moment it is changed.
`readBrowseHistory()` applies retention whenever it loads the file. The audit snapshots both the
history and `tabs.json` before its checks and restores them before exit.

The audit snapshots the existing history, runs its browsing-history checks, and
restores the snapshot before exit so test pages do not remain in the list.

Destructive actions use the in-app `confirmAction` dialog in `renderer.js`
instead of `window.confirm()`, so prompts keep DAVE's dark theme. It is an
`alertdialog` that focuses Cancel, ignores global shortcuts, closes on Escape
or an outside click, and restores focus when it closes. Clearing browsing
history, clearing bookmarks, and clearing cache + cookies all use it. The audit
stubs `window.confirm` to verify it is never called for clearing history.

## Anti-adblock bypass

When a page becomes ready, `installAntiAdblockBypass` runs a page-level guard that watches for visible
overlays with adblock-like markers and removes them. It restores scrolling by setting `overflow: auto`
on the document root and body. The `MutationObserver` stays active for 60 seconds so notices inserted
by delayed detection scripts are removed before they can block the page. The ad filter is untouched:
ads and trackers remain blocked, and no per-site allow-ads state exists.

The audit serves `test/anti-adblock.html`, confirms the blocked ad script still sets the page's error
state, verifies the overlay and scroll lock were removed, and checks that neither the prompt nor the
old allow-ads UI and strings remain.

## Link cards and player keyboard

Video cards are sorted newest-first within each page group. The newest card receives the Latest badge;
older cards are hidden until the group's "Show earlier links" toggle is opened. When the clean player
`player.html` finishes loading, the renderer calls `view.focus()`, so its document-level keyboard handler
works immediately: Space/K plays or pauses, Left/Right seeks five seconds, J/L seeks ten seconds,
Up/Down changes volume, F toggles fullscreen, M mutes, and P toggles picture-in-picture. Modified
shortcuts are ignored and seek targets are clamped to the media duration. The header shows the video's
own title. Error messages keep the technical code and URL in a closed `<details>` element.

Mouse clicks on the player's own buttons clear focus after the click, while keyboard activation keeps
it. Focus on the native `<video>` controls is cleared too, unless it arrived from Tab. Chromium's native
controls otherwise swallow Space and the arrow keys and keep a focus ring on the clicked control; the
audit checks both the custom Playback button and a click on the native timeline.

The `<video>` fills an absolutely positioned box inside `#video-wrap` (`width`/`height` 100%,
`object-fit: contain`). This prevents CSS grid's intrinsic sizing from giving square or vertical media
a height larger than the window, so the full frame and the native controls stay visible. The audit
generates a 240×240 MP4 and checks that the video box matches the player area.

Refreshed HLS playlists whose normalized URL matches an existing visible card create a fresh card and
hide the old one, so an expired URL is not reused while a fresh token is available. The audit covers
newest/older card visibility, the earlier-links toggle, and keyboard focus plus arrow seeking.

## Tabs

The renderer keeps an array of tab objects (`id`, `url`, `title`, `view`, `el`, `loading`,
`playerPageKey`). A tab's webview is created on first activation; its events (`dom-ready`, navigation,
title, failures) update tab state and, only for the active tab, the toolbar, document title, bookmark
star, sidebar groups and loading indicator. The active tab carries `id="view"`, so existing helpers
and tests keep one stable target while inactive webviews stay alive but visibility-hidden.

Session records are normalised before saving: a clean-player tab saves its `page` URL, a start tab
saves `dave:start`, and other http(s) tabs save their URL and title. The main process validates the
payload (http(s) or `dave:start`, at most 50 tabs), writes `tabs.json` after a short debounce and
flushes it synchronously on window close. Restoring only loads the saved active tab immediately;
background tabs are created as lightweight entries and get a webview when first selected.

Tab switching cancels a pending fresh-link refresh, exits fullscreen video, moves keyboard focus to the
new page and updates the UI. Closing the active tab activates the tab to its right or left. Closing the
last tab saves an empty session and asks the main window to close. Tab shortcuts are intercepted in
`before-input-event` for the main window and for guests, so they work while a site page has focus.

The browsing session grants `fullscreen` to tab webviews and to the clean player, while camera,
microphone, geolocation and other permission requests remain denied. Website players can therefore use
their own fullscreen buttons. A guest `enter-html-full-screen` event switches the outer window to full
screen and hides the top bar, tabs and sidebar; leaving fullscreen restores them.

The audit's tab checks use a local two-page server and verify opening, switching, session saving,
closing, the `open` tab command and session sanitization. The UI test exercises Ctrl+T, Ctrl+W,
Ctrl+Tab, Ctrl+Shift+Tab and Ctrl+1/2 from both the window and a guest page, plus the saved session.

## Browser identity

The embedded browser keeps Electron's native user agent. Do not call `session.setUserAgent` on the
browsing partition and do not set `app.userAgentFallback`: Cloudflare Turnstile compares the top-level
page with its cross-origin challenge frame and loops when DAVE presents a rewritten Chrome page
identity there. The `browser.native-ua` audit check guards this behavior.

Some signed media links are tied to the browser's own user agent. The `bvmedia://` proxy and HLS
playlist inspection therefore try the page browser's identity first and fall back to `CHROME_UA` for
CDNs that reject an Electron user agent. `yt-dlp` and update checks continue to use `CHROME_UA`.
The audit serves one playlist that accepts only the browser user agent and another that accepts only
the Chrome user agent, so both paths are exercised. It also checks that once the Chrome profile
succeeds for a server, later requests go straight to it instead of retrying the browser profile each
time.

## Versioning

Use `scripts/bump-version.sh <patch|minor|major> "note"`. The version lives in `app/package.json` and is shown
in the top bar and in Settings.

## Third-party licensing

- IBM Plex Sans Arabic: SIL OFL 1.1 (see `src/ui/fonts/OFL.txt`).
- Shaka Player 5.4.0: Apache-2.0 (license copy in `src/ui/vendor/shaka-player.LICENSE.txt`).
  @ghostery/adblocker: MPL-2.0. tldts-experimental: MIT. EasyList/EasyPrivacy: their respective terms.
- yt-dlp: Unlicense. ffmpeg: GPL build. Widevine CDM: proprietary Google terms.
- Tor 0.4.9.18 (Tor Expert Bundle 16.0.4): GPL build, with bundled libevent and OpenSSL; fetched license
  texts ship in `resources/bin/tor-bundle/docs`.
- Application code: GPL-3.0-or-later. Full notices: ../THIRD_PARTY_NOTICES.md.
