#!/usr/bin/env bash
# ============================================================
#  DAVE — launch the browser
#  If /dev/fuse is missing (rare), automatically fall back to extract-and-run mode.
# ============================================================
set -euo pipefail
HERE="$(dirname "$(readlink -f "$0")")"
APP="$(ls -1 "$HERE"/app/dist/DAVE-*-x86_64.AppImage 2>/dev/null | sort -V | tail -1 || true)"
[ -n "$APP" ] || APP="$(ls -1 "$HERE"/app/dist/BlobBrowser-*-x86_64.AppImage 2>/dev/null | sort -V | tail -1 || true)"

if [ -z "$APP" ] || [ ! -f "$APP" ]; then
  echo "✗ AppImage not found: $APP" >&2
  echo "  Rebuild it with: cd app && ./build-appimage.sh" >&2
  exit 1
fi

[ -e /dev/fuse ] || export APPIMAGE_EXTRACT_AND_RUN=1
exec "$APP" "$@"
