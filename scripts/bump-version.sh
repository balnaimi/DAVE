#!/usr/bin/env bash
# ============================================================
#  Bump the version and record the change in CHANGELOG.md
#
#  Usage:
#     ./scripts/bump-version.sh patch  "bug fix"
#     ./scripts/bump-version.sh minor  "feature"
#     ./scripts/bump-version.sh major  "breaking change"
#
#  Updates app/package.json (single source of the number) then adds an entry to CHANGELOG.md
# ============================================================
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/.."

LEVEL="${1:-}"
NOTE="${2:-}"
if [[ ! "$LEVEL" =~ ^(patch|minor|major)$ ]]; then
  echo "Usage: $0 <patch|minor|major> \"change description\"" >&2
  exit 1
fi

node - "$LEVEL" "$NOTE" <<'NODE'
const fs = require('fs');
const path = require('path');

const level = process.argv[2];
const note = process.argv[3] || '';
const pkgPath = path.join('app', 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

const [maj, min, pat] = String(pkg.version).split('.').map(Number);
const next = level === 'major'
  ? [maj + 1, 0, 0]
  : level === 'minor'
    ? [maj, min + 1, 0]
    : [maj, min, pat + 1];
const version = next.join('.');

pkg.version = version;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

// Keep the package lock's root version in sync with package.json
const lockPath = path.join('app', 'package-lock.json');
if (fs.existsSync(lockPath)) {
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  lock.version = version;
  if (lock.packages && lock.packages['']) lock.packages[''].version = version;
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
}

const today = new Date().toISOString().slice(0, 10);
const heading = { major: '### Breaking changes', minor: '### Features', patch: '### Fixes' }[level];
const entry = `## [${version}] — ${today}\n\n${heading}\n- ${note || 'update'}\n\n---\n\n`;

const clPath = 'CHANGELOG.md';
let changelog = fs.existsSync(clPath) ? fs.readFileSync(clPath, 'utf8') : '# Changelog\n\n';
const anchor = changelog.search(/^## \[/m);
if (anchor === -1) changelog = changelog.replace(/\s*$/, '\n\n') + entry;
else changelog = changelog.slice(0, anchor) + entry + changelog.slice(anchor);
fs.writeFileSync(clPath, changelog);

console.log(version);
NODE

VERSION="$(node -p "require('./app/package.json').version")"
echo "✓ New version: $VERSION"
echo "  Updated: app/package.json + app/package-lock.json + CHANGELOG.md"
echo "  Build the package: cd app && ./build-appimage.sh"
