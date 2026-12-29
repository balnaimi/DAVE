#!/usr/bin/env bash
# ============================================================
#  Install DAVE into the user folder (instead of running it from a FUSE mount)
#
#  Usage:
#     ./install.sh              # normal install (fast)
#     ./install.sh --sandbox    # also enable the Chromium sandbox (sudo)
#
#  Why? Running the AppImage directly mounts it through FUSE under /tmp, which prevents
#  Chromium from spawning GPU/Zygote processes on SELinux systems (Bazzite/Fedora).
#  The extracted install gives the app a real path and correct SELinux labels.
# ============================================================
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

APP="$(ls -1 "$PWD"/dist/DAVE-*-x86_64.AppImage 2>/dev/null | sort -V | tail -1 || true)"
[ -n "$APP" ] || APP="$(ls -1 "$PWD"/dist/BlobBrowser-*-x86_64.AppImage 2>/dev/null | sort -V | tail -1 || true)"
PREFIX="${PREFIX:-$HOME/.local}"
LIB="$PREFIX/lib/dave"
BIN="$PREFIX/bin"
APPS="$PREFIX/share/applications"
ICONS="$PREFIX/share/icons/hicolor"
WITH_SANDBOX=0

for arg in "$@"; do
  case "$arg" in
    --sandbox) WITH_SANDBOX=1 ;;
    -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  esac
done

[ -n "$APP" ] && [ -f "$APP" ] || { echo "✗ AppImage not found. Run ./build-appimage.sh first" >&2; exit 1; }

echo "▸ Removing previous install artifacts"
rm -f "$BIN/blob-browser" "$APPS/blob-browser.desktop" "$ICONS/blob-browser.png" 2>/dev/null || true
rm -rf "$PREFIX/lib/blob-browser"

echo "▸ Extracting package → $LIB"
rm -rf "$LIB"
mkdir -p "$LIB"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
(cd "$TMP" && "$APP" --appimage-extract >/dev/null 2>&1)
cp -a "$TMP/squashfs-root/." "$LIB/"

echo "▸ Creating launcher command"
mkdir -p "$BIN" "$APPS" "$ICONS"
cat > "$BIN/dave" <<EOF
#!/bin/sh
exec "$LIB/AppRun" "\$@"
EOF
chmod +x "$BIN/dave" "$LIB/AppRun"

echo "▸ Icon and desktop entry"
mkdir -p "$ICONS"
if [ -d "$LIB/usr/share/icons/hicolor" ]; then
  cp -a "$LIB/usr/share/icons/hicolor/." "$ICONS/"
else
  mkdir -p "$ICONS/512x512/apps"
  cp "$LIB/dave.png" "$ICONS/512x512/apps/dave.png" 2>/dev/null || true
fi
cat > "$APPS/dave.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=DAVE
Comment=Download And View Easily — Download Audio Video Everywhere
Exec=$BIN/dave %U
Icon=dave
Terminal=false
Categories=Network;AudioVideo;Player;
Keywords=dave;browser;video;download;adblock;audio;record;
StartupWMClass=dave
StartupNotify=true
EOF
chmod +x "$APPS/dave.desktop"
command -v update-desktop-database >/dev/null && update-desktop-database "$APPS" 2>/dev/null || true

# Correct SELinux labels for the new path (important on Bazzite/Fedora)
if command -v restorecon >/dev/null 2>&1; then
  restorecon -R "$LIB" 2>/dev/null || true
  echo "▸ SELinux labels restored"
fi

if [ "$WITH_SANDBOX" = "1" ]; then
  echo "▸ Enabling the Chromium sandbox (sudo)"
  sudo chown root:root "$LIB/usr/lib/dave/chrome-sandbox"
  sudo chmod 4755 "$LIB/usr/lib/dave/chrome-sandbox"
  rm -f "$HOME/.config/DAVE/apprun.conf" 2>/dev/null || true
  echo "✓ Sandbox enabled — startup will be re-tested automatically"
fi

echo
echo "✓ Installed:"
echo "   Command:    $BIN/dave"
echo "   App files:  $LIB"
echo "   Menu:       DAVE"
echo
echo "Try it now: $BIN/dave"
echo "Log for problems: ~/.config/DAVE/apprun.log"
