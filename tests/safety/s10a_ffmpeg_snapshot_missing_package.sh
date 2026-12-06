#!/usr/bin/env bash
set -Eeuo pipefail
root=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
set -a
. "$root/gateway/audio-archive/ffmpeg-toolchain.env"
set +a
container=$(docker create --platform linux/amd64 --network none --user root \
  --entrypoint sh "$FFMPEG_SOURCE_IMAGE" -c '
    set -eu
    mkdir /snapshot
    tar -xzf /snapshot.tar.gz -C /snapshot
    rm /snapshot/community/x86_64/ffmpeg-8.1.3-r0.apk
    if apk --repositories-file /snapshot/repositories add --no-cache ffmpeg=8.1.3-r0 > /tmp/install.log 2>&1; then
      echo "Missing package was unexpectedly accepted" >&2; exit 1
    fi
    grep -E "ffmpeg-8\\.1\\.3-r0|IO ERROR|No such file" /tmp/install.log >/dev/null
    echo "MISSING_SNAPSHOT_PACKAGE=REFUSED"
  ')
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
docker cp "$root/gateway/audio-archive/.ffmpeg-snapshot/snapshot.tar.gz" "$container:/snapshot.tar.gz"
docker start -a "$container"
