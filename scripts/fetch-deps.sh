#!/usr/bin/env bash
# Fetch runtime binaries not stored in git: yt-dlp, ffmpeg (stable branch build),
# Tor (official expert bundle) and Widevine CDM.
# Usage: ./scripts/fetch-deps.sh
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/.."

BIN_DIR="app/resources/bin"
WV_DIR="app/resources/widevine"
FFMPEG_URL="https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n9.1-latest-linux64-gpl-9.1.tar.xz"
YTDLP_URL="https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux"
CHROME_DEB_URL="https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb"
TOR_BUNDLE_VERSION="16.0.4"
TOR_URL="https://archive.torproject.org/tor-package-archive/torbrowser/${TOR_BUNDLE_VERSION}/tor-expert-bundle-linux-x86_64-${TOR_BUNDLE_VERSION}.tar.gz"
TOR_URL_FALLBACK="https://dist.torproject.org/torbrowser/${TOR_BUNDLE_VERSION}/tor-expert-bundle-linux-x86_64-${TOR_BUNDLE_VERSION}.tar.gz"
TOR_SHA256="a5ac5838df392c793e98170ff86b4de01d85e9ac11a6471e5c8b6b60c83fc6c7"
TOR_DIR="$BIN_DIR/tor-bundle"

mkdir -p "$BIN_DIR" "$WV_DIR"

if [ ! -x "$BIN_DIR/yt-dlp" ]; then
  echo "▸ Fetching yt-dlp"
  curl -fL --retry 3 -o "$BIN_DIR/yt-dlp" "$YTDLP_URL"
  chmod +x "$BIN_DIR/yt-dlp"
fi

if [ ! -x "$BIN_DIR/ffmpeg" ]; then
  echo "▸ Fetching ffmpeg 9.1 stable branch"
  tmp="$(mktemp -d)"
  curl -fL --retry 3 -o "$tmp/ffmpeg.tar.xz" "$FFMPEG_URL"
  tar -xJf "$tmp/ffmpeg.tar.xz" -C "$tmp"
  cp "$tmp"/ffmpeg-n9.1-latest-linux64-gpl-9.1/bin/ffmpeg "$BIN_DIR/ffmpeg"
  chmod +x "$BIN_DIR/ffmpeg"
  rm -rf "$tmp"
fi

if [ ! -x "$TOR_DIR/tor/tor" ] || [ ! -f "$TOR_DIR/data/geoip" ] \
    || [ ! -f "$TOR_DIR/data/geoip6" ] || [ ! -x "$TOR_DIR/tor/libssl.so.3" ]; then
  echo "▸ Fetching Tor Expert Bundle ${TOR_BUNDLE_VERSION}"
  tmp="$(mktemp -d)"
  if ! curl -fL --retry 3 -o "$tmp/tor.tar.gz" "$TOR_URL"; then
    echo "  Retrying from dist.torproject.org"
    curl -fL --retry 3 -o "$tmp/tor.tar.gz" "$TOR_URL_FALLBACK"
  fi
  echo "${TOR_SHA256}  $tmp/tor.tar.gz" | sha256sum -c -
  # Only the client daemon, its bundled libraries, geoip data and license texts.
  # Pluggable transports are not included in DAVE and can be added later if
  # bridge support is implemented.
  tar -xzf "$tmp/tor.tar.gz" -C "$tmp" \
    tor/tor tor/libcrypto.so.3 tor/libevent-2.1.so.7 tor/libssl.so.3 \
    data/geoip data/geoip6 docs
  rm -rf "$TOR_DIR"
  mkdir -p "$TOR_DIR/tor" "$TOR_DIR/data" "$TOR_DIR/docs"
  cp -a "$tmp/tor/." "$TOR_DIR/tor/"
  cp -a "$tmp/data/." "$TOR_DIR/data/"
  cp -a "$tmp/docs/." "$TOR_DIR/docs/"
  rm -rf "$tmp"
fi

if [ ! -f "$WV_DIR/manifest.json" ]; then
  echo "▸ Fetching Widevine CDM from the official Chrome package"
  tmp="$(mktemp -d)"
  curl -fL --retry 3 -o "$tmp/chrome.deb" "$CHROME_DEB_URL"
  (cd "$tmp" && ar x chrome.deb && tar -xJf data.tar.xz ./opt/google/chrome/WidevineCdm)
  cp -a "$tmp/opt/google/chrome/WidevineCdm/." "$WV_DIR/"
  rm -rf "$tmp"
fi

echo "✓ Runtime dependencies ready in $BIN_DIR and $WV_DIR"
