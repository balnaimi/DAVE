<div align="center">

<img src="docs/assets/icon.svg" width="112" alt="DAVE icon" />

# DAVE

**Download And View Easily** · *Download Audio Video Everywhere*

A lightweight, desktop-only browser for personal use and learning, designed to capture, play, and save
media you are authorized to access.

[Website](https://balnaimi.github.io/DAVE/) · [Download](https://github.com/balnaimi/DAVE/releases/latest) · [Report an issue](https://github.com/balnaimi/DAVE/issues) · [Security](SECURITY.md)

![Version](https://img.shields.io/badge/version-5.15.0-4c8dff) ![License](https://img.shields.io/badge/license-GPL--3.0--or--later-7a5cff) ![Platform](https://img.shields.io/badge/platform-Linux%20x86__64-34d399)

</div>

<p align="center">
  <img src="docs/assets/screenshot.png" width="900" alt="DAVE main window with its tab strip, media links sidebar and the embedded browser" />
  <br />
  <sub>The DAVE window — tabs at the top, media links on the left, the embedded browser on the right.</sub>
</p>

---

## What is DAVE?

DAVE is a personal browser for Linux. It looks for media links while you browse, lets you play them in a
clean built-in player without site scripts or overlays, and saves the media you are allowed to keep.
The player supports quality selection, playback speed, audio tracks, picture-in-picture and subtitles,
remembers where you stopped, and remembers your audio and subtitle choices for each video. A
**Continue watching** list keeps unfinished videos one click away, and **Retry** renews an expired
link from the source page and returns you to the same position. Downloads can be paused and resumed,
including after a restart. Tabs keep independent pages side by side, and the tabs you leave open are
restored when DAVE starts again.
While a video is present it also blocks page pop-ups and off-site page redirects. It includes a recorder
for audio that a page plays through an in-browser media pipeline, an ad blocker that also bypasses
anti-ad-blocker notices, bookmarks, browsing and
download history with privacy controls, and a built-in user guide. Settings also show whether
hardware video decoding is active and can turn GPU acceleration off when a driver misbehaves. On startup
DAVE restores the active saved tab and checks GitHub for a newer release; the check can be turned off
in Settings → Updates and sends no account or usage data. When Tor is on, that startup check waits for
the Tor connection. An optional **Tor connection** routes
browsing, playback, downloads and update checks through a bundled Tor client; DAVE starts it
automatically and shows its status. Your media, settings,
cookies, bookmarks, browsing history, download state, watch positions, per-video preferences and the open-tab session stay on your computer: there is no
account, no telemetry, and no cloud service.

> **DAVE is intended for personal use and learning.** Use it only with media you own or are otherwise
> permitted to save. Respect copyright, the terms of the sites you use, and applicable law. The project
> does not host, index, or provide any media.

## Highlights

| | |
|---|---|
| **Media capture** | Detects media requests (HLS, DASH, direct files) while you browse. |
| **Page extraction** | When a video is only delivered to the browser, extracts its formats into one **VIDEO** card with Play and Download. |
| **Embedded players** | Media inside embedded frames is labelled with the player/server host; repeated HLS entries are collapsed. |
| **Clean player** | Plays HLS, DASH and direct media through Shaka Player, with quality, speed, audio and picture-in-picture controls, no site scripts or overlays, and remembers your place plus audio and subtitle choices per video. |
| **Continue watching** | Lists unfinished videos with progress. Resume from the saved position, remove entries, or clear the list with a confirmation dialog. |
| **Fresh links** | Retry on an expired link reloads the source page, waits for a new link, then reopens the clean player at the same position. |
| **Tabs** | Independent tabs via +, Ctrl+T or the link right-click menu. Ctrl+Tab and Ctrl+1–9 switch tabs, Ctrl+W closes one, and open tabs are restored on the next start. |
| **Subtitles** | Lists subtitle tracks found in the stream or page, and loads local `.srt` / `.vtt` files. |
| **Clean viewing** | The watch action is primary, a ready notice opens the best video in one click, and Settings can open detected videos automatically with per-site exceptions. An open video's card shows **On clean player**. |
| **Browsing history** | Every page you visit is saved locally in a searchable history, opened from the toolbar or with `Ctrl+H`. Settings → Privacy can stop recording or delete history automatically after 7, 30, 90 days or one year. |
| **Performance** | Hardware video decoding is on by default; Settings → Performance can turn GPU acceleration off after a restart and shows the decoder status. |
| **Downloads** | Merges audio and video, supports pause/resume, persists unfinished jobs across restarts, retries network failures, and saves sequential file names. |
| **Updates** | Checks GitHub for a newer release at startup, offers a verified AppImage download, and can be turned off in Settings. |
| **Recorder** | Captures audio that a page plays in real time, including streams decrypted by the page. Recording stops automatically after playback ends, with an optional silence timeout. |
| **Formats** | Save recordings as WebM/Opus, MP3 (320 kbps), M4A (AAC 256 kbps), or WAV. |
| **Track splitting** | Optional approximate split when a playlist moves to the next item. |
| **Ad blocking** | Bundled filter lists plus a playback guard for pop-ups and off-site redirects. Media and verification challenges are never blocked. |
| **Anti-adblock bypass** | Sites that hide content behind an anti-ad-blocker notice are handled automatically: the notice is removed while ads and trackers stay blocked. |
| **Privacy** | Everything is local: settings, bookmarks, cookies, history, download state, watch positions, per-video preferences and the open-tab session stay in your profile. |
| **Tor connection** | Optional **Connect through Tor** mode routes browsing, playback, downloads and update checks through a bundled Tor client, shows connection status and keeps traffic blocked while the tunnel is unavailable. |
| **Two languages** | English is the default. Switch to Arabic with one toolbar button; the in-app guide is bilingual. |
| **User guide** | Built in English and Arabic, opened from the toolbar help button, the empty sidebar, or F1. |
| **Desktop only** | Linux x86_64 (Electron). No mobile app, no web app, fixed desktop layout. |

## Install

Pick the latest `.AppImage` from [Releases](https://github.com/balnaimi/DAVE/releases/latest), then:

```bash
chmod +x DAVE-*.AppImage
./DAVE-*.AppImage --appimage-extract-and-run
```

For the best experience on SELinux systems (Bazzite, Fedora), install the extracted copy into your user folder:

```bash
git clone https://github.com/balnaimi/DAVE.git
cd DAVE/app
./install.sh              # installs ~/.local/bin/dave + menu entry
./install.sh --sandbox    # optional: also install the Chromium SUID sandbox (sudo)
```

Launch **DAVE** from the application menu or run `~/.local/bin/dave`.

- Minimum window: **1240 × 720** (desktop only).
- The launcher entry is **DAVE**; the internal command is `dave`.

## Build from source

Requirements: Linux x86_64, Node.js 22+, npm, git, and the usual AppImage build tools (`unzip`, `xdg-utils`, `fuse` optional).

```bash
git clone https://github.com/balnaimi/DAVE.git
cd DAVE

# 1. Fetch runtime dependencies (not stored in git): Widevine-enabled Electron, yt-dlp, ffmpeg, Tor Expert Bundle, Widevine CDM
./scripts/fetch-electron.sh 45.5.0
./scripts/fetch-deps.sh

# 2. Install JS deps and build
cd app
npm ci
./build-appimage.sh      # -> dist/DAVE-<version>-x86_64.AppImage
./install.sh            # optional user install
```

Pinned runtime components (latest stable at release time):

| Component | Version |
|---|---|
| Electron (castLabs, Widevine) | 45.5.0+wvcus |
| Chromium / Node (bundled) | 156 / 24 |
| Shaka Player | 5.4.0 |
| @ghostery/adblocker | 2.20.3 |
| tldts-experimental | 7.4.19 |
| yt-dlp | 2026.12.12 |
| ffmpeg | 9.1 static (GPL build) |
| Tor (official Expert Bundle) | 0.4.9.18 (bundle 16.0.4) |
| Widevine CDM | 4.10.3112.0 |

## Usage

1. Browse to a page with media and play it for a moment. Website videos can also use their own
   fullscreen button; DAVE fits the video to the window and **Esc** returns.
2. Use **Watch clean** on the video card (or in the ready notice) to watch in the clean player. Nothing
   is downloaded. While the video is open, that card's button turns green and reads **On clean player**;
   return to the source page to see **Watch clean** again. If a signed link has expired, press **Retry**
   in the player; DAVE returns to the source page for a fresh link and resumes at your position.
3. The **Continue watching** button in the toolbar lists unfinished videos. Use **Resume** to continue,
   or remove entries with **×**; **Clear list** asks for confirmation.
4. To save a copy, open the **Links** panel, choose a quality, and press **Download**. If the page exposes
   no direct link, a **VIDEO** card with the extracted qualities appears automatically. Use **Pause**
   and **Resume** in the Downloads list; unfinished downloads return after a restart.
5. To save protected/encrypted audio, play the track and use **Record**; use **Split** to store separate
   tracks, and choose **Format** (MP3 for players that require it). Recording stops automatically 10
   seconds after playback stops; if another track starts within that time, recording continues. Settings
   can turn this off and can optionally stop after silence.
6. Press **Ctrl+H** or the clock button to open browsing history, search for a page, and click to return
   to it.
7. Sites that hide content behind an anti-ad-blocker notice are handled automatically. DAVE removes the
   notice while ads and trackers stay blocked.
8. Switch the interface language at any time with the **EN/AR** button in the toolbar.
9. To use Tor, open **Settings → Tor connection** and turn on **Connect through Tor**. DAVE includes
   Tor and starts it automatically; no extra installation is needed. While connected, browsing,
   playback, downloads and update checks use Tor. The status is shown in Settings and by the Tor chip in
   the toolbar. Turning Tor on or off pauses active downloads; resume them when Tor is ready. Reload
   open pages after connecting. Tor hides your IP address but does not make you anonymous; some sites
   block Tor, and links opened in another browser are outside DAVE.

Use the tab strip to keep several pages open at once. Right-click a link and choose **Open link in new tab**
to open it in another tab; you can also press **+** or **Ctrl+T**. Open tabs are restored when DAVE starts.

### User guide

Open the built-in guide with the **?** button in the toolbar, the button in the empty sidebar, or **F1**.
It covers quick start, clean viewing, continue watching, fresh links, tabs and session restore, playback options, protection,
anti-ad-blocker notices, latest links, browsing history and its privacy settings, downloads,
recording, Tor connection, bookmarks, hardware acceleration, player shortcuts and troubleshooting.

### Tor connection

- **Settings → Tor connection → Connect through Tor** starts DAVE's bundled Tor client and switches
  browsing, playback, downloads and update checks to it. While Tor is on, the browser, media proxy and
  update sessions use a local SOCKS5 proxy, and yt-dlp downloads use a proxy that resolves names through
  Tor. WebRTC's non-proxied UDP is disabled.
- If Tor cannot connect, DAVE keeps browsing traffic blocked until you press **Retry** or turn Tor off.
  At startup, restored tabs wait behind a small Tor connection screen instead of failing to load.
- Switching Tor on or off pauses active downloads so they cannot keep using the previous route. Resume
  them from the Downloads list when Tor is ready. Reload pages that were open before you turned Tor on.
- Tor hides the IP address that sites see, but DAVE is not an anonymity-hardened browser: it does not
  change browser fingerprints, isolate tabs or Tor circuits, or route links opened in another browser.
  Some sites block Tor, and pages may load more slowly. Links you open in another browser use that
  browser's connection.
- While Tor is on, DAVE pauses automatic Widevine component updates. Protected playback uses the CDM
  bundled with DAVE; component updates resume after Tor is turned off and DAVE is restarted.

<p align="center">
  <img src="docs/assets/guide.png" width="900" alt="DAVE in-app user guide" />
</p>

### Clean viewing

- **Watch clean** opens the current video in the built-in player, away from the site's scripts and overlays.
  The ready notice appears automatically when a video is detected. While that video is open, its card's
  button turns green, shows a check and reads **On clean player**; returning to the source page restores
  **Watch clean**.
- **HLS and DASH** streams play in the clean player through Shaka Player. Direct files use the native
  video element. The player library is bundled locally, so playback does not need a CDN.
- When an HLS master playlist separates audio or subtitle tracks, DAVE keeps the master and hides the
  audio-only entries, so **Watch clean** plays the picture together with its sound.
- Wide, square and vertical videos keep their full frame in the clean player. The video fits inside the
  window with black bars when needed, so the playback controls stay visible; use fullscreen or **F** for
  a larger view.
- Settings → **Open videos in the clean player automatically** makes detected videos switch to the clean
  player. Add sites to **Sites that never auto-open** to keep normal browsing there.
- While a video is present, page pop-ups are blocked instead of replacing the page, and page-initiated
  navigation or redirects to other sites are stopped. DAVE's own toolbar navigation always works. Use the
  **Open** action on a notification if a blocked link is legitimate.
- The toolbar protection counter combines banner/tracker blocks with blocked pop-ups and redirects. The
  **Clear blocked sites** button in Settings clears hosts remembered from repeated pop-up attempts or
  playback redirects.
- The **Subtitles** button in the clean player lists tracks found in the stream or on the page and can
  load a local `.srt` or `.vtt` file. The menu can also turn subtitles off. DAVE remembers the chosen
  subtitle (or "Off") for that video.
- The **Playback** menu sets video quality, speed or audio track. Auto quality is the default; the
  chosen speed is remembered for future videos and works on direct files too. The **PiP** button
  (or **P**) keeps the video in a small window while you browse. The selected audio track is
  remembered for that video.
- When you reopen the same video, the clean player offers **Resume** or **Start over**. The saved
  position is cleared when the video ends. The **Continue watching** list gathers unfinished videos
  from all pages and only includes positions that can actually be resumed.
- The clean player takes keyboard focus as soon as it opens: **Space** or **K** plays/pauses, **Left**/**Right**
  seeks five seconds, **J**/**L** seeks ten seconds, **Up**/**Down** changes volume, **F** toggles
  fullscreen, **M** mutes, and **P** toggles picture-in-picture. Using the volume, timeline or a menu
  with the mouse does not take over the keyboard, so these shortcuts keep working; **Tab** still moves
  through the player controls.
- In the video-links sidebar, the newest link for a page is marked **Latest** and earlier links from
  that page stay tucked under **Show earlier links**. When the same HLS playlist is detected again with
  a fresh token, its card uses the new token instead of leaving a stale copy. If the player reports an
  expired link, press **Retry**; DAVE visits the page, waits for its player to request a fresh link,
  and reopens the player at the saved position.
- The clean player uses the same browser identity as the embedded page, so signed links that work in
  the page also work in the player. For subsequent requests DAVE remembers which identity and
  referer profile worked for each media server and tries it first.

<p align="center">
  <img src="docs/assets/clean-active.png" width="390" alt="A video card highlighted in green with an On clean player button while its video is open" />
  <br />
  <sub>While a video is open in the clean player, its card’s button reads <strong>On clean player</strong>.</sub>
</p>

### Tabs and session restore

- Open a new tab with **+** in the tab strip, with **Ctrl+T**, or by right-clicking a link and choosing
  **Open link in new tab**. Click a tab to switch, or use **Ctrl+Tab** and **Ctrl+Shift+Tab**.
  **Ctrl+1** to **Ctrl+9** select a tab, and **Ctrl+9** always selects the last tab.
- **Ctrl+W** closes the active tab; middle-clicking a tab closes that tab. Closing the last tab closes the
  DAVE window.
- Each tab is its own page with its own back/forward history and clean player. A tab that is showing the
  clean player reopens its source page after a restart.
- Open tabs are saved to the DAVE profile and restored at startup. Restored background tabs load when you
  first select them, while the tab that was active loads immediately. DAVE's start page is restored as a
  new tab.
- Closing the tab that is recording stops that recording; switching tabs does not stop it.

### Sites that hide content while ad blocking is on

- Some sites check for an ad blocker and hide their content behind a notice. DAVE detects those
  anti-ad-blocker overlays and removes them automatically, restoring scrolling.
- Ads and trackers stay blocked. DAVE does not offer to allow ads on the site to get past the notice,
  and there is no per-site ad permission to manage.
- Page pop-ups and playback redirects remain blocked.
- If a site still hides its content, reload the page or open the detected video in the clean player.

### Browsing history

<img src="docs/assets/history.png" width="900" alt="DAVE browsing history window with search, page entries and clear controls" />

- Standard web pages you open are recorded automatically. Entries are de-duplicated by address and show
  the page title, address, and last-visit time. DAVE's own start page and clean player are not recorded.
- Open history with the clock button in the toolbar or **Ctrl+H**. Search titles and addresses, click an
  entry to open it, remove single entries, or clear the whole list.
- Clearing history asks for confirmation in a dark dialog that matches the rest of DAVE. Cancelling or
  pressing **Esc** keeps the list; clearing it does not remove bookmarks, downloads or cookies.
- Browsing history is stored only in your DAVE profile. It is not sent anywhere.
- **Settings → Privacy** can stop saving history, or automatically delete entries after 7, 30, 90 days
  or one year. Turning recording off keeps the history already saved; changing the retention period
  deletes older entries immediately.

<img src="docs/assets/confirm.png" width="900" alt="DAVE dark confirmation dialog for clearing browsing history" />

### Keyboard shortcuts

`Ctrl+L` address bar · `Ctrl+R` reload · `Ctrl+Shift+R` hard reload · `Ctrl+D` bookmark · `Ctrl+H` browsing history ·
`Ctrl+Shift+Delete` clear cache · `F1` user guide · `Esc` close dialogs.

Tabs: **Ctrl+T** new tab · **Ctrl+W** close tab · **Ctrl+Tab** / **Ctrl+Shift+Tab** next or previous ·
**Ctrl+1–9** select a tab (**Ctrl+9** last).

Clean player: **Space**/**K** play or pause · **Left**/**Right** seek 5 seconds · **Up**/**Down** volume ·
**F** fullscreen · **M** mute · **P** picture in picture · **J**/**L** seek 10 seconds.

## Languages

- **English** is the default interface language.
- **Arabic** is available from the toolbar button, or **Settings → Language**.
- Every Arabic string lives only in `app/src/ui/locales.js`; the website keeps Arabic in `docs/i18n/ar.json`.
  The rest of the code, comments, and documentation are English-only.

## Versioning

DAVE uses [Semantic Versioning](https://semver.org/):

| Bump | Use |
|---|---|
| **MAJOR** | breaking or structural change (new architecture, incompatible settings, redesign) |
| **MINOR** | backward-compatible feature or significant UI change |
| **PATCH** | backward-compatible fix with no interface change |

Every change bumps the version with `./scripts/bump-version.sh <major|minor|patch> "note"`. The version is
shown in the top bar and in **Settings → Version**, and every GitHub release includes the matching changelog.

## Roadmap ideas

- Per-site capture rules and ignore lists.
- Editable split markers in the clean player (cut before saving).
- Batch conversion of existing recordings.
- Additional UI translations (the translation file is already isolated for this).

## License and third-party notices

DAVE's own source code and documentation are licensed under **GPL-3.0-or-later**. See [LICENSE](LICENSE).
Bundled third-party components keep their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Widevine CDM is proprietary and subject to its own terms.

Security reports: **bghub@balnaimi.com** — see [SECURITY.md](SECURITY.md).
