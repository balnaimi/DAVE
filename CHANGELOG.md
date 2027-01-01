# Changelog

All notable changes to DAVE. Versions follow [Semantic Versioning](https://semver.org/):
`MAJOR.MINOR.PATCH` — major for breaking/structural changes, minor for features, patch for fixes.
Entries from the previous UI/language era are summarized.

## [5.15.0] — 2027-01-01

### Features
- **Optional Tor connection.** Settings now has a **Tor connection** section with **Connect through
  Tor**. DAVE includes the official Tor Expert Bundle (Tor 0.4.9.18) and starts it automatically, so
  there is nothing extra to install. At startup, DAVE shows a small connection screen and waits for Tor
  before restoring tabs; the toolbar shows a Tor status chip, and Settings shows progress, errors and a
  **Retry** button.
- **What goes through Tor.** The browser partition, the clean player's media proxy session and the
  default session used by update checks receive a local SOCKS5 proxy. yt-dlp downloads and format
  lookups use a SOCKS5h proxy (remote name resolution), and WebRTC's non-proxied UDP is disabled on
  every page. A request guard blocks new page requests while the proxy changes.
- **Fail-closed behavior.** If Tor cannot connect or stops unexpectedly, DAVE keeps browser traffic
  blocked (the session proxy points at a closed loopback port) until you retry or turn Tor off. Tor
  failures do not fall back to the normal connection. A 120-second startup timeout reports an error.
- **Safety while switching.** Turning Tor on or off pauses active yt-dlp download jobs so they cannot
  keep their previous route. Resume them from the Downloads list when Tor is ready. On a runtime
  reconnect, the toast offers **Reload pages** for pages that were already open.
- **Update and component handling.** Automatic update checks wait until Tor connects. Automatic
  Widevine component updates are disabled while Tor is on (and disabled at launch with
  `--disable-component-update` when Tor starts enabled); protected playback uses the CDM bundled with
  DAVE. Update checks and downloads themselves run through the Tor session.
- **Tor UI and localization.** Added the toolbar chip, Settings toggle/status/progress/Retry, the
  startup gate with Retry and Turn off Tor, and English/Arabic strings, including a new guide section
  that explains what is routed, what pauses, and the limits of Tor mode.
- **Build integration.** `scripts/fetch-deps.sh` now downloads the official Linux x86_64 Tor Expert
  Bundle 16.0.4, verifies its pinned SHA-256 checksum, and places the client, libraries, geoip files and
  license texts under `resources/bin/tor-bundle`. The build script requires those files; the AppImage
  includes them.
- Tor hides the IP address that sites see, but DAVE is not an anonymity-hardened browser. It does not
  change browser fingerprints or isolate tabs/circuits, links opened in another browser are outside
  DAVE, and some sites block Tor. These limits are stated in the guide, README and website.

### Tests
- Added a hidden end-to-end `--tor-test`. In a completely hidden window it checks the startup gate and
  that tabs wait for Tor; verifies that the browser, media-proxy and app sessions use the Tor SOCKS
  proxy and reach a Tor exit; checks WebRTC policy, yt-dlp proxy arguments and remote DNS resolution
  through a local mock SOCKS server; then disables and re-enables Tor through the Settings UI. All
  checks passed on the source tree.
- The windowed audit was not run for this release to avoid opening test windows on the desktop. The
  installed 5.15.0 build passes the hidden Tor test (all 35 checks), the recording test, the HLS
  audio-group test and the fullscreen-policy test.

### Notes
- New build-time dependency: the Tor Expert Bundle (GPL build; license texts in
  `resources/bin/tor-bundle/docs`). `THIRD_PARTY_NOTICES.md`, `SECURITY.md` and the developer guide
  document Tor, its routing and its limits.

---

## [5.14.0] — 2026-12-31

### Features
- **Automatic recording stop.** By default, recording now stops 10 seconds after the page's audio or
  video stops playing (pauses or finishes). If playback starts again within those 10 seconds, recording
  continues. This prevents a recording from running indefinitely after a playlist ends.
- Settings now has **Stop recording 10 seconds after playback stops** (on by default) and an optional
  **Also stop recording after silence** control with Off, 10, 30 or 60 seconds. The silence option uses
  the captured audio level and can also stop when a player still looks open; because quiet sections of
  a recording can trigger it, it is off by default.
- A notice names the reason when the recording ends automatically: **Playback ended — recording stopped
  automatically** or **Silence detected — recording stopped automatically**. The saved file then follows
  the normal conversion and Downloads path.
- The recording capture hook now mixes captured media through an analyser and exposes active-media and
  silence status to the renderer. The recorder's timer was reduced to one second so the stop is prompt.
- Updated the in-app guide, settings UI, README, website, developer guide and Arabic text.

### Tests
- Added a hidden end-to-end `--record-stop-test`. In a non-visible window it records local silent audio,
  verifies the default automatic stop after playback ends, changes the settings through the UI and
  verifies the optional 10-second silence stop. Both recordings were saved and both notices appeared.
- Added no new windowed tests; the standard windowed audit was not run for this release, to avoid
  opening test windows on the desktop.
- The installed 5.14.0 build passes the hidden recording, HLS audio-group and fullscreen-policy checks.

---

## [5.13.5] — 2026-12-31

### Fixes
- **Website video fullscreen now works.** The browser session previously granted fullscreen only to
  DAVE's own clean player, so a site's fullscreen button or native video fullscreen control did
  nothing. Fullscreen is now permitted for website tabs as well, including players inside embedded
  frames. DAVE hides its toolbar, tab strip and sidebar while the site video is fullscreen; leaving
  fullscreen restores them.
- The clean player's fullscreen still works. Camera, microphone, geolocation and other permission
  requests remain denied.
- Updated the in-app quick-start guide, README and developer guide.

### Tests
- Added a hidden `--fullscreen-policy-test` check that validates the fullscreen allow/deny policy
  without creating a window. It passes on the source tree and on the installed 5.13.5 build. The
  windowed full audit was not run for this patch to avoid interrupting the desktop.

---

## [5.13.4] — 2026-12-31

### Fixes
- **Watch clean now plays the picture with sound when a site separates audio and video.** Some HLS
  master playlists declare alternate audio/subtitle playlists with `#EXT-X-MEDIA`. DAVE now resolves
  those URIs and hides their child playlists behind the master. Previously the audio-only playlist
  appeared as its own HLS card; choosing Watch clean on it played sound with no picture.
- The master card remains the Watch clean source and plays the video with its audio. Wide, square and
  vertical video layout, the player shortcuts and the active-card highlight are unchanged.
- Updated the in-app guide, README and developer documentation.

### Tests
- Added a hidden-window `--audio-group-test` check. It serves a local HLS master with an
  `#EXT-X-MEDIA` audio group and verifies that the audio card is hidden under the master. It shows no
  window, so it can run without interrupting the desktop.
- Added audit coverage `sniff.hls-audio-group`. The full windowed audit was not run for this patch to
  avoid interrupting the desktop; the previous release passed 133/133.

---

## [5.13.3] — 2026-12-30

### Fixes
- **Square and vertical videos no longer push the player out of view.** In the clean player, the
  `<video>` now fills the video area while keeping its aspect ratio, so the full frame and the native
  controls stay visible. Previously a square video could take its intrinsic height and extend below
  the window, so the player only became visible after entering fullscreen. Wide videos keep their
  letterboxing.
- The fix applies to every aspect ratio. The top bar, Playback/Subtitles controls and sidebar
  continue to work as before; the player controls stay at the bottom of the window.
- Updated the in-app guide, README, developer guide, website and Arabic text.

### Tests
- The audit now generates a local 240×240 MP4, opens it in the clean player and verifies that the
  video box fits and fills the player area and uses `object-fit: contain`. The installed build passes
  **133/133** checks and the UI test.

---

## [5.13.2] — 2026-12-30

### Fixes
- **Player shortcuts keep working after using the controls with the mouse.** Clicking the native
  volume, timeline, play or fullscreen controls, or the player's Playback/Subtitles menus, no longer
  leaves keyboard focus on that control. Space, the arrow keys, J/L, F, M and P keep working without
  clicking the video again, and the focus outline no longer stays on the clicked control.
- Mouse clicks on the player's own buttons clear focus after the click, while keyboard activation
  (Tab and Enter/Space) keeps focus for accessibility. Focus reached with Tab on the native video
  controls is kept, so keyboard navigation of those controls still works.
- Updated the in-app guide, README, developer guide, website and Arabic text.

### Tests
- The audit now clicks the Playback button with the mouse and verifies that Space plays the video while
  the menu stays open, and clicks the native video timeline and verifies that arrow keys reach the
  player after focus is cleared. The installed build passes **132/132** checks and the UI test.
- The UI test continues to pass with the new focus handling.

---

## [5.13.1] — 2026-12-30

### Fixes
- **The video card now shows when its video is already in the clean player.** Opening a
  video changes that card's **Watch clean** button to green with a check mark and the label
  **On clean player**; the card is highlighted and the button is disabled, so it is clear
  that clean viewing is already active. Going back to the source page, or switching to a
  tab that is not playing, restores **Watch clean**.
- The player URL now carries the stream id (`sid`) so the sidebar can identify exactly which
  card is open in the player. Older player URLs and Continue watching entries still match by
  media URL.
- Updated the in-app guide, README, website and Arabic text to explain the active state, and
  added a screenshot of the card.

### Tests
- The audit now checks the active card state and that going Back restores Watch clean
  (**130/130** checks), in addition to the original Watch clean label and button checks.
- The UI test also checks the active card's green state, label and check icon.
- The installed 5.13.1 build passes the full **130/130** audit and the UI test.

---

## [5.13.0] — 2026-12-30

### Features
- **True tabs.** A new tab strip sits under the toolbar. Every tab is an independent
  `<webview>` in the same persistent browsing session, with its own page,
  back/forward history, clean player and title. Switching tabs updates the
  address bar, window title, navigation buttons, bookmark star, tab strip and
  all page-specific panels.
- Open a tab with **+**, **Ctrl+T**, or **Open link in new tab** in a link's
  right-click menu. Close it with the tab's ×, a middle-click, or **Ctrl+W**.
  **Ctrl+Tab** and **Ctrl+Shift+Tab** cycle tabs; **Ctrl+1** to **Ctrl+9**
  select a tab (Ctrl+9 goes to the last one). Closing the last tab closes the
  window.
- **Session restore.** Open tabs are saved to `tabs.json` in the DAVE profile
  with their URLs, titles and the active tab index. They are restored at the
  next start: the active tab loads immediately and background tabs load when
  first selected. A tab that was showing the clean player reopens its source
  page, and a tab on DAVE's start page reopens as a new tab. The session file is
  validated and limited to 50 tabs; a synchronous save on window close catches
  changes made just before quitting.
- The clean player's tab keeps the video title, and the start page no longer
  displays its local file path in the address bar.

### Fixes and internals
- Playback protection is now tracked per tab. A video in one tab no longer arms
  the navigation guard for other tabs, and navigating one tab does not disarm
  another tab's guard.
- Recording remembers the tab where it started. Switching tabs keeps the
  recording running and the stop button acts on that tab. Closing the recording
  tab stops it with a notice.
- A crashed tab now reloads only that tab instead of the active one, and close
  events from tabs being torn down no longer show a crash notice.
- A pending fresh-link refresh or fullscreen video is canceled cleanly when its
  tab is closed or another tab is selected.

### Tests and documentation
- Added audit coverage for opening and switching tabs, titles and address
  updates, session saving, active-tab selection, closing the active tab,
  opening a link through the tab command, and session-file sanitization.
- Extended the UI test to create and close tabs with **Ctrl+T**, **Ctrl+W**,
  **Ctrl+Tab**, **Ctrl+Shift+Tab** and **Ctrl+1/2**, including from inside a
  page (guest focus), and to verify the saved session.
- Verified a real two-tab session across two launches: both tabs and the active
  tab were restored, and closing the active tab loaded the remaining tab.
- The installed build passes **128/128** audit checks and the UI test. A real
  two-tab session was also restored in a fresh launch of the installed build.
- Updated the README, developer guide, website, Arabic text, in-app user guide,
  version references and documentation screenshots (now showing the tab strip).

---

## [5.12.0] — 2026-12-30

### Features
- **Faster repeat playback.** DAVE now remembers which request profile — the
  page's browser identity with or without a referer — works for each media
  server and tries it first for later manifests and segments. If a server's
  requirements change, the other profiles are still tried and the winning one
  is updated. This stops every segment from repeating the same failed
  identity/referer attempts and applies to both playlist inspection and the
  media proxy.
- **Smart Retry for expired links.** When a signed link expires, Retry in the
  clean player now goes back to the source page so the site's own player
  requests a fresh link, then reopens the clean player with the new link and
  resumes at the saved position. A notice explains that play may need to be
  pressed on the page; the wait lasts up to 90 seconds and stops as soon as a
  new link appears. The saved per-video key is preserved so the position and
  audio/subtitle choices carry over. Errors without a source page still reload
  as before.
- **Continue watching.** A new toolbar button lists unfinished videos with
  their title, stop position, total duration, progress bar and last update.
  Resume opens the clean player at the saved position, × removes one entry,
  and Clear list asks for confirmation in DAVE's themed dialog. Only positions
  the player can actually resume (at least 10 seconds in and 10 seconds left)
  are listed. Saved positions now also keep the source page, title, link,
  referrer and type so the list and the Resume action survive a restart.
- **Per-video audio and subtitle preferences.** The clean player remembers the
  chosen audio track and subtitle track (or "Off", or a subtitle found on the
  page) for each video. Choices are stored in `player-prefs.json` for up to
  180 days (at most 500 videos), sent through the token-gated
  `bvmedia://prefs` route and matched by language, label, roles and channels.
  An "Off" choice continues to stop subtitles even when tracks load after the
  metadata.
- **Browsing-history privacy.** Settings → Privacy now has **Save browsing
  history** and **Automatically delete browsing history** (keep until cleared,
  or delete after 7, 30, 90 days or one year). Turning recording off keeps
  what is already saved; choosing a retention removes older entries
  immediately. History remains local to the DAVE profile.
- **Hardware acceleration controls.** Settings → Performance has a **Use
  hardware acceleration (GPU)** switch, applied after restart, and the About
  section shows whether hardware video decoding is active. The option is read
  before Electron starts its GPU process so it takes effect on the next
  launch. Default remains on.
- **Clean-player polish.** The header and window title now show the video's own
  title instead of "Clean view". Technical error details are collapsed behind
  **Technical details**. **J** and **L** seek 10 seconds back or forward, and
  the on-screen hint and user guide list the new keys.

### Tests and documentation
- Added audit coverage for profile caching, smart link refresh, continue
  watching (storage, API, dialog, removal and resume), the preferences
  round-trip, audio and subtitle restoration, history recording and retention
  settings, the hardware-acceleration setting and GPU status, the player title,
  J/L keys and collapsed error details.
- The installed build passes **122/122** audit checks and the UI test. README,
  the website, English and Arabic guide text, documentation screenshots, and
  the version references were updated.

---

## [5.11.2] — 2026-12-30

### Fixes
- The clean player now sends media requests with the page browser's own
  identity. Some signed HLS links are tied to the browser `User-Agent` and
  language; the proxy was presenting a plain Chrome identity instead, so a
  stream that played in the embedded page failed in the clean player with
  `Shaka 1001` / HTTP 403. Media requests now try the browser identity first and
  keep the Chrome identity as a fallback for CDNs that need it.
- HLS playlist inspection uses the same browser-first identity and fallback, so
  signed master playlists are still parsed into one merged quality card.
- Added audit checks that serve one playlist accepting only the browser
  identity and another accepting only the Chrome fallback. The HLS variant
  dedupe fixture now requires the browser identity for playlist inspection.
  The installed build passes **106/106** audit checks and the UI test.

---

## [5.11.1] — 2026-12-30

### Fixes
- Clearing browsing history now asks for confirmation in DAVE's own dark
  dialog instead of the browser's light native prompt. The same themed dialog
  is used when clearing bookmarks and when clearing cache and cookies.
- The confirmation dialog has a Delete icon, a clear title and explanation,
  **Cancel** and action buttons, supports Escape and an outside click, focuses
  Cancel by default and returns focus when it closes. Global shortcuts are
  ignored while it is open, and clearing browsing history leaves bookmarks,
  downloads and cookies untouched.
- Added English and Arabic wording for the confirmation dialog and explained
  that clearing history does not affect bookmarks, downloads or cookies.
- The audit suite now checks that the native `confirm()` prompt is not called,
  the themed dialog opens as an `alertdialog`, Cancel and Escape close only the
  prompt while keeping history, and confirming clears it. The installed build
  passes **104/104** audit checks and the UI test.

---

## [5.11.0] — 2026-12-30

### Features
- Added a **Playback** menu to the clean player. When the stream offers more
  than one quality it shows them and switches between **Auto** (adaptive
  bitrate) and a manual resolution; choosing a quality disables ABR and Auto
  re-enables it.
- Added audio-track selection when an HLS or DASH stream carries more than one
  distinct audio language or rendition. Rows are de-duplicated and show the
  codec and channel count, and the currently active track is marked.
- Added playback speeds from 0.5× to 2×. The selected speed is remembered in
  `settings.playbackRate`, is returned with the clean-player metadata and is
  saved through the token-gated `bvmedia://rate` route. It applies to HLS,
  DASH and direct files and survives reopening the player.
- Added picture-in-picture. A **PiP** button appears when the runtime supports
  it, its tooltip and pressed state follow the PiP window, and **P** toggles PiP
  from the keyboard. Escape and outside clicks close the new menu, and the
  Playback menu stays open after changing speed.
- Kept the existing DAVE player look, subtitle menu, resume prompt, keyboard
  shortcuts and error screens. The audio and quality controls use the bundled
  Shaka Player; no new dependency was added.
- Updated the user guide, README, website and English/Arabic translations for
  the Playback menu and picture-in-picture.
- Added a local DASH fixture with English and Arabic audio. The audit suite now
  covers manual quality and Auto/ABR, audio switching, speed persistence and
  picture-in-picture, for a total of **103** checks.

---

## [5.10.0] — 2026-12-29

### Features
- Replaced hls.js with **Shaka Player 5.4.0** for the clean player. HLS and DASH links
  both play directly now; DASH previously stopped at a "not supported" message. Direct
  files keep the native video element.
- All HLS and DASH requests (manifests, segments and license requests) go through the
  token-gated `bvmedia://` proxy. The player registers the scheme with Shaka's HTTP
  fetch plugin and restores the original URIs so relative playlists and MPDs resolve.
- HLS streams that serve MPEG-TS segments under an `image/bmp` content type, with a
  small BMP header before the TS data, are recognised and played. This keeps the clean
  player compatible with providers that disguise segments to avoid CDN restrictions.
- Asynchronous playback failures map to the existing expired, not found, network,
  decode and stream-failure messages. A network failure retries the page once with
  `direct=1` before giving up.
- Shaka's native text displayer powers manifest subtitles, including default tracks.
  Site subtitles and local `.srt`/`.vtt` files keep working through the same menu.
- The error screen's **Retry**, **Copy link** and **Back** actions now work.
- Added local DASH and BMP-disguised HLS fixtures, with audit coverage for HLS and
  DASH playback, engine selection (Shaka, no hls.js), default HLS subtitles, local
  subtitle loading, disguised TS segments, resume and error messages.
- Updated the user guide, README, website and third-party notices. The vendored
  Shaka Player build includes its Apache-2.0 license text.

---

## [5.9.0] — 2026-12-29

### Features
- Replaced the per-site "Allow ads" prompt and settings list with automatic anti-ad-blocker bypass.
  DAVE removes anti-ad-blocker notices automatically and restores scrolling while ads and trackers
  remain blocked. There is no per-site ad permission or allow-ads button.
- The clean player takes keyboard focus when it opens. Space or K plays/pauses, Left/Right seeks five
  seconds, Up/Down changes volume, F toggles fullscreen, and M mutes. Modified shortcuts are left alone
  and seek targets are clamped to the media duration.
- The sidebar marks the newest link for each page as **Latest** and keeps older links behind **Show
  earlier links**. Refreshed HLS playlists with new tokens replace the previous card, and re-detected
  cards no longer move outside their page group.
- Updated the user guide, README and website with the new controls and link behaviour.
- The audit suite now covers the anti-adblock bypass (with no allow-ads prompt), player keyboard focus
  and arrow seeking, the newest card, the earlier-links toggle, and removal of the 5.8.0 allow-ads UI.

### Fixes
- Keyboard shortcuts in the clean player no longer require clicking the video first.
- Expired or protected links now point back to a page reload and the newest available link.
- Re-detected stream cards stay inside their page group.

---

## [5.8.0] — 2026-12-29

### Features
- Added per-site ad-blocking exceptions. Some sites hide their content when they detect an ad
  blocker; DAVE now detects those anti-ad-blocker overlays and offers **Allow ads here** for the
  current site only, then reloads it. The site's ads and trackers can then load; the notice and
  Settings state this. Ad blocking stays on elsewhere, and pop-up and redirect protection remains
  active.
- Added Settings → **Sites where ads and trackers are allowed**, with buttons to allow the current
  site and remove exceptions. The list persists in `settings.adblockAllowedSites`.
- The toolbar protection chip now shows when ads are allowed on the current site.
- Updated the user guide, README, website, and developer notes with the new options.
- The audit suite now covers the anti-ad-blocker notice, one-click allowing, persistence, settings
  management, the Settings add button, isolation from other sites, and removal.

---

## [5.7.0] — 2026-12-29

### Features
- Added persistent browsing history. Every standard web page you open is saved locally with its title
  and last-visit time. Entries are de-duplicated by address and limited to 1,000; DAVE's start page and
  clean player are not recorded.
- Added a History button in the toolbar and a **Ctrl+H** shortcut. The browsing history window lists
  pages newest-first, filters by title or address as you type, opens any entry, removes individual
  entries, and clears the whole list after confirmation.
- The browser history is stored in `browsing-history.json` in the local DAVE profile and is never
  uploaded. The history window and the new guide section are available in English and Arabic.
- Updated the user guide, README and website to describe browsing history.
- The audit suite now covers history recording, persistence, de-duplication, the history window,
  search, opening an entry, removal, clearing, and the shortcut from both the main window and the
  embedded page.

---

## [5.6.0] — 2026-12-29

### Features
- Downloads can be paused and resumed, including after closing and reopening DAVE. A paused
  download keeps its partial data and shows Resume and Cancel; a stopped or failed job keeps its
  progress for the next attempt.
- Network failures are retried automatically (up to two times) with a visible retry state. If the
  job still fails, the row offers Retry; Cancel removes the partial file.
- The clean player remembers where you stopped for each page/video and asks whether to continue
  when you reopen it. Choose Resume or Start over; finished videos clear the saved position.
- The clean player has a Subtitles menu. It lists tracks found in an HLS stream, subtitle files
  requested by the page, and subtitle formats reported by page extraction; it also loads local
  `.srt` and `.vtt` files. Subtitles can be turned off, and caption tracks are labelled.
- Subtitle decoding accepts UTF-8 and UTF-16 with a Windows-1256 fallback, and SRT cues are
  converted to WebVTT in the player.
- Updated the user guide, README and website to describe the new download, resume and subtitle
  features.

---

## [5.5.1] — 2026-12-29

### Fixes
- Fixed human-verification pages that kept returning to the challenge after the checkbox was
  pressed. DAVE was presenting a rewritten Chrome identity to the page while the cross-origin
  verification frame kept Electron's native identity; the mismatch made the challenge restart
  instead of completing. The embedded browser now keeps Electron's native user agent, so the page
  and its verification frame agree. This makes the browser recognizable as an embedded Electron
  browser, while media fetching and downloads continue to use a standard Chrome user agent.
- Added an audit check (`browser.native-ua`) that fails if the browsing user agent is rewritten
  again.

---

## [5.5.0] — 2026-12-29

### Features
- Added an in-app update notifier. At startup DAVE checks GitHub for the latest release and, when a
  newer version exists, shows a bar below the toolbar with the new version and a Download update
  button. The download saves the AppImage to the configured DAVE download folder, verifies the
  SHA-256 digest published by GitHub, and makes it executable. Progress is shown in the bar, and a
  notification offers to show the downloaded file.
- Settings → Updates shows the check status, allows a manual check, and includes a “Check for
  updates automatically” switch (on by default). Automatic checks can be disabled; manual checks
  still work. The release check is the only automatic request DAVE makes to the network, and it sends
  no account or usage data.
- The user guide now has an Updates section describing the alert and download.

---

## [5.4.2] — 2026-12-29

### Fixes
- Fullscreen now works in the clean player. The browsing session was refusing the video's fullscreen
  request with all other browser permissions, so the native fullscreen button and the F shortcut
  appeared to do nothing. Fullscreen is now allowed for DAVE's own clean player page. While a video is
  fullscreen, the top bar, bookmarks bar, and sidebar are hidden so the video fills the window; they
  return when fullscreen ends.

---

## [5.4.1] — 2026-12-29

### Fixes
- HLS quality copies are collapsed into one card even when a site requests the quality playlists with
  per-request path tokens. A page that used to show the same video several times (separate 720p, 360p
  and master cards) now keeps the master card with its quality selector. Child playlists are matched by
  page, CDN host, and file name, and hidden as soon as the master playlist is parsed.
- Opening another stream from the clean player no longer repeats the “— Clean view” suffix in the window
  title. The clean player and download history now use the stream's own page title instead of the title
  of the currently open page.

---

## [5.4.0] — 2026-12-29

### Features
- Added a bilingual in-app user guide in English and Arabic. It opens from a new toolbar help button, the
  empty Video links sidebar, or the F1 key. It covers quick start, clean viewing, protection while
  watching, downloads, recording, bookmarks, player shortcuts, and troubleshooting.
- F1 toggles the guide even while a web page has keyboard focus. Escape closes the guide along with the
  other dialogs.
- The start page shortcut hint now points to F1 for the guide.

### Fixes
- Escape now also closes the bookmarks dialog.

---

## [5.3.0] — 2026-12-29

### Features
- Clean viewing is now the primary action: the watch button on each card is labelled and primary, while
  Download becomes secondary. A ready notification opens the best video on the current page in one click.
- Added an automatic clean-viewing option in Settings. Detected videos open in the clean player
  automatically, with a per-site exclusion list for sites that should keep their normal player.
- New playback guard: while a video is present, page-initiated navigation and server redirects to other
  sites are blocked. DAVE's own navigation (address bar, back/forward, reload, clean player) remains allowed.
- Pop-ups are always blocked instead of replacing the current page, including windows a page opens for its
  own host. A notification offers an explicit Open action for legitimate cases.
- Ad and tracker blocking now shares one protection counter with blocked pop-ups and redirects.
- Sites that repeatedly try to open pop-ups, or redirect during playback, can be remembered and blocked later.
  The list can be cleared from Settings.
- Playback-guard and remembered-host checks now use public-suffix-aware site matching, so unrelated sites
  on shared regional suffixes are not treated as the same site.

### Notes
- Automatic clean viewing is off by default. Enable it in Settings and add exclusions as needed.
- Media requests, playback verification and human-verification challenges are still allowed.
- Ads embedded inside a video stream itself are not removed by the player.

---

## [5.2.0] — 2026-12-29

### Features
- Embedded-player attribution: media requested by an embedded frame now shows the player/server host as the
  primary label, with the media host kept in the tooltip. Grouping still follows the top-level page.
- Frame-aware references: the clean player, format lookup, downloads, and context-menu actions use the
  originating frame URL as the HTTP referer.
- HLS deduplication: playlist comparison ignores ephemeral auth/token query parameters and is scoped per
  page. Token-refreshed master playlists and their known variant playlists collapse into one card.
- HLS child variants are hidden even when the player fetches them with a refreshed token.
- Playlist inspection now tries referer/origin/bare request profiles with browsing cookies, so variant
  detection works when a CDN rejects a cross-origin playlist request.

### Fixes
- Fixed an undefined helper when refreshing an already-known stream; the current page URL is now used.

### Notes
- Embedded players are not auto-clicked. Sites whose players require a manual click or a Cloudflare-style
  verification remain user-driven.

---

## [5.1.0] — 2026-12-29

### Features
- Page-level video extraction as a fallback when no direct video stream is sniffed. For pages with a video
  element, DAVE extracts the available formats from the page and adds one **VIDEO** card with quality
  choices.
- The page-level card supports **Play** in the clean player and **Download** in the requested quality,
  including merged audio and video.
- yt-dlp now runs with the bundled Electron binary as its JavaScript runtime and an embed-compatible
  extraction client, so no separate Node or Deno installation is required.
- Format summaries now include the direct URL and protocol of each quality; the clean player uses them for
  page-level playback.

### Fixes
- Small interface sound files from a page are no longer listed as media links when page-level formats are
  available.
- Sidebar link groups now use the full page address (ignoring tracking parameters), so different media
  pages that share a path stay in separate groups.
- The page-level **Watch** action now opens the clean player with the selected quality instead of treating
  the page address itself as a stream.
- Widevine CDM initialization now goes through Electron's component API at startup, restoring DRM playback
  in the packaged build; the bundled CDM copy remains an offline fallback.

### Notes
- No user data is migrated; existing settings, bookmarks, cookies, and history are untouched.

---

## [5.0.1] — 2026-12-29

### Documentation and website
- Added a real screenshot of the DAVE window (media sidebar, detected media cards and built-in player) to the
  top of the website and to the README, replacing the illustrative CSS mock-up.
- Kept the real Settings screenshot in the website desktop section.
- The website header now shows the current application version.
- Fixed a horizontal overflow in the Arabic (right-to-left) website layout caused by the hidden skip link.

### Notes
- No functional application changes; the release updates the version string and documentation only.

---

## [5.0.0] — 2026-12-29

### Breaking changes
- Licensed DAVE under **GPL-3.0-or-later** (replacing MIT) and added the full license text.
- Project renamed consistently across the app, launcher, installer, and package metadata;
  contact address added (`bghub@balnaimi.com`).
- Desktop-only statement: fixed 1240 × 720 minimum window, no mobile/web targets.

### Features
- Visible **EN/AR** language button in the toolbar (English default; Arabic loaded from the translation file).
- Settings → About now shows license, contact and source links.
- New **website** (GitHub Pages) with English default and an Arabic toggle.
- Refreshed ad-block filter lists; removed non-English rules to keep the repository English-only.
- GitHub project infrastructure: README, changelog, contribution/security/code-of-conduct policies,
  issue and pull-request templates, CI syntax checks and release assets.

### Runtime updates
- ffmpeg upgraded to the **9.1** stable branch build (BtbN, GPL).
- Electron 45.5.0 (castLabs, Widevine), hls.js 1.7.5, @ghostery/adblocker 2.20.3 and yt-dlp 2026.12.12 remain at their latest stable versions.

---

## [4.2.0] — 2026-12-26

### Features
- Desktop-only UI: removed responsive/mobile breakpoints and viewport-scaled layout, fixed desktop sidebar and modal sizes, minimum window 1240x720

---

## [4.1.0] — 2026-12-25

### Features
- New unified brand icon (letter D + play mark) applied consistently to the app, launcher, window, AppImage, top bar and start page

---

## [4.0.1] — 2026-12-25

### Fixes
- Center the start-page brand (icon + DAVE + tagline) above the search box

---

## [4.0.0] — 2026-12-25

### Breaking changes
- Full rename to DAVE: launcher command ~/.local/bin/dave, install dir ~/.local/lib/dave, AppImage binary and desktop entry named dave, user data moved to ~/.config/DAVE with automatic migration from Blob Browser

---

## [3.0.0] — 2026-12-25

### Breaking changes
- **Complete UI rebuild** (v3): new layout, design system, SVG icon sprite, RTL/LTR aware.
- **English is the default UI language**; Arabic UI is opt-in in Settings → Language.
- All user-facing strings moved to `src/ui/locales.js`. Code, comments and docs are English-only.
- Version badge added to the top bar.

### Features
- Language picker (English/Arabic) with live DOM translation and webview-page injection.
- Unified i18n for app shell, start page, clean player, context menus and dialogs.

## [2.10.0] — 2026-12-25

### Features
- Renamed the application to **DAVE — Download And View Easily / Download Audio Video Everywhere**.
- New AppImage name (`DAVE-<version>-x86_64.AppImage`) and desktop entry.

## [2.9.0] — 2026-12-25

### Features
- Recording format selector: WebM (Opus), MP3 320 kbps, M4A (AAC 256), WAV; applies to recordings and split parts.
- Format selector in the toolbar and in Settings.

## [2.8.1] — 2026-12-24

### Fixes
- Persist the `splitRecordings` setting in `settings:set` (the button previously only changed its appearance).
- Save switch boundaries next to recordings (`*.segments.json`).
- Fix console-message parsing in the webview guest.

## [2.8.0] — 2026-12-24

### Features
- UI refresh with IBM Plex Sans Arabic; toolbar Split button; start page rebuilt.

## [2.7.2] — 2026-12-24

### Fixes
- Split boundary now uses the media element `emptied` event, landing inside the track gap.

## [2.7.1] — 2026-12-24

### Fixes
- Auto-split is optional and **off by default** (single complete recording).
- Approximate boundary improved using the new source's `currentTime`.

## [2.7.0] — 2026-12-24

### Features
- Automatic splitting at source-switch boundaries.

## [2.6.1] — 2026-12-24

### Fixes
- Recording continues across tracks when the site reuses the same audio element and swaps its source.
- Shadow DOM / iframe source scanning.

## [2.6.0] — 2026-12-24

### Features
- Continuous recording across sequential tracks via WebAudio mixing; timer and UI state sync.

## [2.5.0] — 2026-12-24

### Features
- Fixed sidebar layout (links + downloads) instead of a toggle drawer/bottom bar.
- Updated Electron 45.5.0, hls.js 1.7.5, yt-dlp 2026.12.12.

## [2.4.0] — 2026-12-24

### Features
- Player recorder button for protected/encrypted audio.

## [2.3.0] — 2026-11-18

### Features
- Arabic browsing locale, pdf viewer support.

## [2.2.0] — 2026-11-18

### Features
- Clear cache options, hard reload (Ctrl+Shift+R), ignore-cache menu item.

## [2.0.0–2.1.9] — 2026-11-02 to 2026-11-18

### Fixes
- Fixed startup sandbox/GPU failures on Bazzite/SELinux (removed `CHROME_DESKTOP`, extracted installer).
- SVG icons replacing glyphs, bookmark manager, search start page, dark RTL UI.

## Earlier versions

Detect-and-download prototype (Blob Video): yt-dlp/ffmpeg bundling, HLS/DASH sniffing and download, DRM notice
(no DRM decryption), progressive UI improvements.
