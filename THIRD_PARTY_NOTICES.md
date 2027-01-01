# Third-party notices

DAVE's own code is licensed under **GPL-3.0-or-later**. The desktop application also uses or bundles the
following third-party components. They are not covered by DAVE's license; their own terms apply.

| Component | Purpose | License / terms |
|---|---|---|
| Electron 45.5.0 (castLabs Widevine-enabled build) | Desktop runtime / Chromium | MIT (Electron); Chromium BSD-style licenses; castLabs build terms |
| Widevine CDM 4.10.3112.0 | DRM playback | Proprietary Google terms; not redistributable without permission |
| Shaka Player 5.4.0 | HLS and DASH playback in the clean player | Apache-2.0 |
| @ghostery/adblocker 2.20.3 | Ad/tracker filtering | MPL-2.0 |
| tldts-experimental 7.4.19 | Public-suffix aware host matching | MIT |
| EasyList / EasyPrivacy filter lists | Ad-block rules | See upstream project terms (easylist.to) |
| yt-dlp 2026.12.12 | Media downloading | Unlicense |
| ffmpeg 9.1 static (BtbN GPL build) | Media conversion / remuxing | GPL (build-dependent); see upstream |
| Tor 0.4.9.18 (Tor Expert Bundle 16.0.4) | Optional Tor network connection | GPL-3.0 (this Tor build); bundled libevent (BSD-3-Clause), OpenSSL (Apache-2.0); license texts in `resources/bin/tor-bundle/docs` |
| IBM Plex Sans Arabic | UI font | SIL Open Font License 1.1 |

Copies of some licenses are included with the relevant packages or inside the installed application
resources. For avoidance of doubt, nothing in DAVE's GPL license grants rights to the proprietary
Widevine CDM or to third-party trademarks.

Builds produced from this repository fetch runtime binaries via `scripts/fetch-deps.sh`; those files are not
part of the source tree.

The Tor Expert Bundle is downloaded from the Tor Project and its SHA-256 checksum is verified during the
build. Tor's source code and signing keys are available from the Tor Project
(<https://www.torproject.org/download/tor/> and <https://gitlab.torproject.org/tpo/core/tor/>).
