#!/usr/bin/env bash
# ============================================================
#  Build a portable DAVE AppImage — without electron-builder
#  Usage:  ./build-appimage.sh
#  Output:      dist/DAVE-<version>-x86_64.AppImage
# ============================================================
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

ROOT="$(pwd)"
DIST="$ROOT/dist"
APPDIR="$ROOT/.appdir"
ELECTRON_DIST="$ROOT/node_modules/electron/dist"
VERSION="$(node -p "require('./package.json').version")"
OUT="$DIST/DAVE-${VERSION}-x86_64.AppImage"
CACHE="$ROOT/../.cache"

blue()  { printf '\033[1;34m%s\033[0m\n' "$*"; }
ok()    { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }

[ -x "$ELECTRON_DIST/electron" ] || {
  echo "✗ Electron not found. Run: npm install"; exit 1; }
[ -x "$ROOT/resources/bin/yt-dlp" ] || { echo "✗ resources/bin/yt-dlp is missing"; exit 1; }
[ -x "$ROOT/resources/bin/tor-bundle/tor/tor" ] || {
  echo "✗ resources/bin/tor-bundle/tor/tor is missing — run scripts/fetch-deps.sh"; exit 1; }

blue "▸ Cleaning"
rm -rf "$APPDIR"
rm -f "$DIST"/BlobVideo-*-x86_64.AppImage "$DIST"/BlobBrowser-*-x86_64.AppImage "$DIST"/DAVE-*-x86_64.AppImage
mkdir -p "$APPDIR/usr/lib/dave" "$APPDIR/usr/share/applications" \
         "$APPDIR/usr/share/icons/hicolor/512x512/apps" "$DIST"

blue "▸ Copying Electron"
cp -a "$ELECTRON_DIST/." "$APPDIR/usr/lib/dave/"
rm -rf "$APPDIR/usr/lib/dave/resources/default_app.asar"
mv "$APPDIR/usr/lib/dave/electron" "$APPDIR/usr/lib/dave/dave"

# Trim locale files to reduce size
if [ -d "$APPDIR/usr/lib/dave/locales" ]; then
  find "$APPDIR/usr/lib/dave/locales" -type f \
    ! -name 'en-US.pak' ! -name 'ar.pak' -delete || true
fi
rm -f "$APPDIR/usr/lib/dave/LICENSE" "$APPDIR/usr/lib/dave/version"

blue "▸ Copying the app"
APP_RES="$APPDIR/usr/lib/dave/resources/app"
mkdir -p "$APP_RES"
cp -a src test package.json "$APP_RES/"
mkdir -p "$APP_RES/build" && cp build/icon.png "$APP_RES/build/"

# Bundled tools (yt-dlp + ffmpeg) must be in resources/bin next to app
mkdir -p "$APPDIR/usr/lib/dave/resources/bin"
cp -a resources/bin/. "$APPDIR/usr/lib/dave/resources/bin/"

# Widevine CDM (to play protected content)
mkdir -p "$APPDIR/usr/lib/dave/resources/widevine"
cp -a resources/widevine/. "$APPDIR/usr/lib/dave/resources/widevine/"

# Ad-block filter lists + cosmetic CSS
mkdir -p "$APPDIR/usr/lib/dave/resources/filters"
cp -a resources/filters/. "$APPDIR/usr/lib/dave/resources/filters/"

# Runtime libraries (ad-block engine) — without electron
mkdir -p "$APP_RES/node_modules"
for d in node_modules/*; do
  [ -e "$d" ] || continue
  [ "$(basename "$d")" = "electron" ] && continue
  cp -a "$d" "$APP_RES/node_modules/"
done

# Simplified package.json without dev dependencies
node -e "
const p = require('./package.json');
const slim = { name: p.name, productName: p.productName, version: p.version,
  description: p.description, main: p.main, author: p.author, license: p.license };
require('fs').writeFileSync('$APP_RES/package.json', JSON.stringify(slim, null, 2));
"

blue "▸ Icon and launcher entry"
cp build/icon.png "$APPDIR/dave.png"
cp build/icon.png "$APPDIR/.DirIcon"
for size in 16 24 32 48 64 96 128 256 512; do
  mkdir -p "$APPDIR/usr/share/icons/hicolor/${size}x${size}/apps"
  cp "build/icons/icon-${size}.png" "$APPDIR/usr/share/icons/hicolor/${size}x${size}/apps/dave.png"
done
cp packaging/dave.desktop "$APPDIR/dave.desktop"
cp packaging/dave.desktop "$APPDIR/usr/share/applications/dave.desktop"

cat > "$APPDIR/AppRun" <<'EOF'
#!/bin/sh
# AppRun — AppImage entry point
HERE="$(dirname "$(readlink -f "$0")")"
export PATH="$HERE/usr/lib/dave:$PATH"
# Browser language preference — navigator.languages = ["ar","en"] and Accept-Language = Arabic
export LANGUAGE="ar:en"

BIN="$HERE/usr/lib/dave/dave"
CONF="${XDG_CONFIG_HOME:-$HOME/.config}/DAVE/apprun.conf"
LOG="${XDG_CONFIG_HOME:-$HOME/.config}/DAVE/apprun.log"

log() {
  mkdir -p "$(dirname "$LOG")" 2>/dev/null
  printf '%s %s\n' "$(date -Is 2>/dev/null || echo '-')" "$*" >> "$LOG" 2>/dev/null
}

# Some distros disable user namespaces; pass --no-sandbox only then
SANDBOX_FLAG=""
MAXNS="$(cat /proc/sys/user/max_user_namespaces 2>/dev/null || echo 1)"
CLONE="$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo 1)"
if [ "${MAXNS:-1}" -lt 1 ] 2>/dev/null || [ "${CLONE:-1}" = "0" ]; then
  SANDBOX_FLAG="--no-sandbox"
fi

log "=== launch args=[$*] sandbox_flag=[$SANDBOX_FLAG] session=${XDG_SESSION_TYPE:-?} desktop=${XDG_CURRENT_DESKTOP:-?} flatpak=${FLATPAK_ID:-none} home=$HOME"

# If the user passes explicit flags, respect them and test nothing
for arg in "$@"; do
  case "$arg" in
    --no-sandbox|--disable-gpu) log "explicit flags, exec directly"; exec "$BIN" "$@" ;;
  esac
done

# Previously working settings on this machine
if [ -f "$CONF" ]; then
  SAVED="$(sed -n 's/^FLAGS="\(.*\)"$/\1/p' "$CONF")"
  log "saved flags=[$SAVED]"
  exec "$BIN" $SAVED "$@"
fi

remember() {
  mkdir -p "$(dirname "$CONF")" 2>/dev/null
  printf 'FLAGS="%s"\n' "$1" > "$CONF" 2>/dev/null
  log "remembered flags=[$1]"
}

ERR="$(mktemp 2>/dev/null || echo /tmp/dave.err)"

# Attempt 1: default settings
"$BIN" $SANDBOX_FLAG "$@" 2>"$ERR"
STATUS=$?
log "attempt1 flags=[$SANDBOX_FLAG] exit=$STATUS $(tail -2 "$ERR" 2>/dev/null | tr '\n' ' ' | cut -c1-300)"
[ "$STATUS" -eq 0 ] && { remember "$SANDBOX_FLAG"; exit 0; }

# Attempt 2: without the sandbox
echo "… retrying without the sandbox" >&2
cat "$ERR" >&2 2>/dev/null
"$BIN" --no-sandbox "$@" 2>"$ERR"
STATUS=$?
log "attempt2 flags=[--no-sandbox] exit=$STATUS $(tail -2 "$ERR" 2>/dev/null | tr '\n' ' ' | cut -c1-300)"
[ "$STATUS" -eq 0 ] && { remember "--no-sandbox"; exit 0; }

# Attempt 3: without GPU acceleration
echo "… retrying without GPU acceleration" >&2
"$BIN" --no-sandbox --disable-gpu --disable-software-rasterizer "$@" 2>"$ERR"
STATUS=$?
log "attempt3 flags=[--no-sandbox --disable-gpu] exit=$STATUS $(tail -2 "$ERR" 2>/dev/null | tr '\n' ' ' | cut -c1-300)"
[ "$STATUS" -eq 0 ] && remember "--no-sandbox --disable-gpu --disable-software-rasterizer"

rm -f "$ERR" 2>/dev/null
log "all attempts failed (last exit=$STATUS)"
exit "$STATUS"
EOF
chmod +x "$APPDIR/AppRun" "$APPDIR/usr/lib/dave/dave"

chmod -R a+rX "$APPDIR"

blue "▸ Fetching appimagetool"
TOOL="$CACHE/appimagetool-x86_64.AppImage"
if [ ! -x "$TOOL" ]; then
  mkdir -p "$CACHE"
  curl -fsSL -o "$TOOL" \
    https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage
  chmod +x "$TOOL"
fi

blue "▸ Building the AppImage"
# APPIMAGE_EXTRACT_AND_RUN=1 works even without /dev/fuse in the build environment
ARCH=x86_64 VERSION="$VERSION" APPIMAGE_EXTRACT_AND_RUN=1 "$TOOL" --no-appstream "$APPDIR" "$OUT"

chmod +x "$OUT"
ok "Ready: $OUT"
ls -lh "$OUT"
