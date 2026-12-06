#!/usr/bin/env bash
set -Eeuo pipefail

fail() { printf 'FFMPEG SNAPSHOT REFUSED: %s\n' "$*" >&2; exit 1; }
root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
# Reviewed identity is shared with the Docker build.
set -a
. "$root/ffmpeg-toolchain.env"
set +a
[[ "$FFMPEG_SNAPSHOT_SHA256" =~ ^[0-9a-f]{64}$ && "$FFMPEG_SNAPSHOT_SIZE" =~ ^[0-9]+$ ]] || fail 'invalid snapshot identity'
[[ "$FFMPEG_SNAPSHOT_URL" == https://github.com/meser-recovery/starter-package/releases/download/* ]] || fail 'invalid snapshot URL'
[[ $# -eq 0 || ( $# -eq 2 && "$1" == '--from-file' ) ]] || fail 'usage: prepare-ffmpeg-snapshot.sh [--from-file <verified-backup-archive>]'
if [[ $# -eq 2 ]]; then
  [[ -f "$2" && ! -L "$2" ]] || fail 'source archive missing or unsafe'
fi
output_dir="$root/.ffmpeg-snapshot"
[[ ! -L "$output_dir" ]] || fail 'snapshot directory is a symlink'
mkdir -p "$output_dir"
[[ -d "$output_dir" && ! -L "$output_dir" ]] || fail 'snapshot directory is unsafe'
output="$output_dir/snapshot.tar.gz"
[[ ! -L "$output" ]] || fail 'snapshot destination is a symlink'
tmp=$(mktemp "$output_dir/.snapshot.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
if [[ $# -eq 2 ]]; then
  cat -- "$2" > "$tmp"
else
  command -v curl >/dev/null || fail 'curl is required to download the snapshot'
  curl --fail --location --silent --show-error --proto '=https' --proto-redir '=https' \
    --connect-timeout 15 --max-time 300 --max-filesize "$FFMPEG_SNAPSHOT_SIZE" \
    --output "$tmp" "$FFMPEG_SNAPSHOT_URL" || fail 'snapshot download failed'
fi
[[ "$(wc -c < "$tmp" | tr -d '[:space:]')" == "$FFMPEG_SNAPSHOT_SIZE" ]] || fail 'snapshot size mismatch'
if command -v sha256sum >/dev/null; then actual=$(sha256sum "$tmp"); actual=${actual%% *}
elif command -v shasum >/dev/null; then actual=$(shasum -a 256 "$tmp"); actual=${actual%% *}
else fail 'SHA-256 utility unavailable'; fi
[[ "$actual" == "$FFMPEG_SNAPSHOT_SHA256" ]] || fail 'snapshot SHA-256 mismatch'
chmod 0644 "$tmp"
mv -f "$tmp" "$output"
printf 'FFMPEG_SNAPSHOT=PASS SHA256=%s SIZE=%s PATH=%s\n' "$actual" "$FFMPEG_SNAPSHOT_SIZE" "$output"
