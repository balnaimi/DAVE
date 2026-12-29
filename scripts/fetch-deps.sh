#!/usr/bin/env bash
# Fetch runtime binaries not stored in git: yt-dlp, ffmpeg (stable branch build) and Widevine CDM.
# Usage: ./scripts/fetch-deps.sh
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/.."

BIN_DIR="app/resources/bin"
WV_DIR="app/resources/widevine"
FFMPEG_URL="https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n9.1-latest-linux64-gpl-9.1.tar.xz"
YTDLP_URL="https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux"
CHROME_DEB_URL="https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb"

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

if [ ! -f "$WV_DIR/manifest.json" ]; then
  echo "▸ Fetching Widevine CDM from the official Chrome package"
  tmp="$(mktemp -d)"
  curl -fL --retry 3 -o "$tmp/chrome.deb" "$CHROME_DEB_URL"
  (cd "$tmp" && ar x chrome.deb && tar -xJf data.tar.xz ./opt/google/chrome/WidevineCdm)
  cp -a "$tmp/opt/google/chrome/WidevineCdm/." "$WV_DIR/"
  rm -rf "$tmp"
fi

echo "✓ Runtime dependencies ready in $BIN_DIR and $WV_DIR"
