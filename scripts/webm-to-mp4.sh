#!/usr/bin/env bash
# Convert WebM recordings to MP4 for universal playback
# Usage: ./scripts/webm-to-mp4.sh file.webm [file2.webm ...]
set -euo pipefail

[[ $# -ge 1 ]] || { echo "Usage: $0 <file.webm> [...]" >&2; exit 1; }
command -v ffmpeg >/dev/null || { echo "❌ ffmpeg is not installed" >&2; exit 1; }

for f in "$@"; do
  out="${f%.*}.mp4"
  echo "🎞  $f → $out"
  ffmpeg -hide_banner -loglevel warning -y -i "$f" \
    -c:v libx264 -preset slow -crf 18 -pix_fmt yuv420p \
    -c:a aac -b:a 192k -movflags +faststart "$out"
done
echo "✅ Done."
