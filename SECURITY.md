# Security Policy

## Supported versions

The latest release of DAVE is supported with security fixes.

## Reporting a vulnerability

Please do not open a public issue for security problems. Email **bghub@balnaimi.com** with:

- a description of the issue and its impact;
- steps to reproduce (proof of concept if possible);
- the DAVE version and Linux distribution (`~/.local/bin/dave --info` output is helpful).

You will receive a reply as soon as possible. Please allow time for a fix before public disclosure.

## Scope

DAVE is a local desktop application. It runs an embedded Chromium browser, uses a custom
`bvmedia://` media proxy restricted by a per-session token, and bundles ad-blocking filter lists.
Reports about sandbox escapes, proxy token leakage, path traversal in downloads, or unexpected
remote code execution are especially welcome.

## Third-party components

Electron/Chromium, Widevine CDM, yt-dlp, ffmpeg, Shaka Player and filter lists are third-party
components with their own security processes. See `THIRD_PARTY_NOTICES.md`.

## Tor mode

The optional Tor connection runs a bundled Tor client and routes DAVE's browser, media proxy, download
and update traffic through it while enabled. WebRTC's non-proxied UDP is disabled and browsing traffic
stays blocked if Tor is enabled but not connected. Tor mode is not an anonymity-hardened browser: it
does not change the browser fingerprint, isolate tabs or Tor circuits, or proxy links opened in another
application. Local history, cookies, downloads and other profile data are still stored as usual. While
Tor is on, automatic Widevine component updates are paused.
