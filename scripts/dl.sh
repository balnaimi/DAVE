#!/usr/bin/env bash
# ============================================================
# Download a stream URL (m3u8 / mpd / direct mp4) at best quality via yt-dlp
# Usage:
#   ./scripts/dl.sh "<url>" [output folder]
# Optional variables:
#   COOKIES_FROM_BROWSER=firefox|chrome|chromium|brave|edge
#   REFERER="https://site.com/"   UA="Custom User-Agent"
#   FORMAT=1080|best   (list options: yt-dlp -F "<url>")
# ============================================================
set -euo pipefail

if [[ $# -lt 1 || "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
fi

command -v yt-dlp >/dev/null || { echo "❌ yt-dlp is not installed" >&2; exit 1; }

URL="$1"
OUT="${2:-$PWD/downloads}"
mkdir -p "$OUT"

args=(
  --no-playlist
  -N 8
  -o "$OUT/%(title).120s [%(id)s].%(ext)s"
  --merge-output-format mp4
  --no-mtime
  -R 5 --fragment-retries 10
  -P "temp:$OUT/.tmp"
)

[[ -n "${FORMAT:-}" ]] && args+=(-f "$FORMAT")
[[ -n "${COOKIES_FROM_BROWSER:-}" ]] && args+=(--cookies-from-browser "$COOKIES_FROM_BROWSER")
[[ -n "${REFERER:-}" ]] && args+=(--referer "$REFERER")
[[ -n "${UA:-}" ]] && args+=(--user-agent "$UA")

echo "⬇️  $URL"
yt-dlp "${args[@]}" "$URL"
echo "✅ Done — files in: $OUT"
