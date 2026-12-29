#!/usr/bin/env bash
# ============================================================
#  Fetch the castLabs Widevine-enabled Electron build (latest stable)
#  and replace node_modules/electron/dist — required for a clean build
#
#  Usage:  ./scripts/fetch-electron.sh [version]
# ============================================================
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/.."

VERSION="${1:-45.5.0}"
URL="https://github.com/castlabs/electron-releases/releases/download/v${VERSION}+wvcus/electron-v${VERSION}+wvcus-linux-x64.zip"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "▸ Downloading Electron ${VERSION}+wvcus"
curl -fsSL -o "$TMP/electron.zip" "$URL"
unzip -q "$TMP/electron.zip" -d "$TMP/dist"

echo "▸ Replacing node_modules/electron/dist"
rm -rf app/node_modules/electron/dist
cp -a "$TMP/dist" app/node_modules/electron/dist

# Update the version in package.json to match what we actually run
node -e "
const fs = require('fs');
const p = JSON.parse(fs.readFileSync('app/package.json', 'utf8'));
p.devDependencies = p.devDependencies || {};
p.devDependencies.electron = '${VERSION}';
p.electronRuntime = '${VERSION}+wvcus (castLabs, Widevine L3)';
fs.writeFileSync('app/package.json', JSON.stringify(p, null, 2) + '\n');
"

echo "✓ Ready: $(app/node_modules/electron/dist/electron --no-sandbox --version 2>/dev/null | tail -1)"
