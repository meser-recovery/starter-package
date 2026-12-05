FROM node:24-alpine@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf AS snapshot

# Verify and unpack the content-addressed snapshot in a disposable build stage.
COPY ffmpeg-toolchain.env /tmp/ffmpeg-toolchain.env
COPY .ffmpeg-snapshot/snapshot.tar.gz /tmp/snapshot.tar.gz
RUN --network=none set -a \
    && . /tmp/ffmpeg-toolchain.env \
    && set +a \
    && test "$(wc -c < /tmp/snapshot.tar.gz | tr -d '[:space:]')" = "$FFMPEG_SNAPSHOT_SIZE" \
    && echo "$FFMPEG_SNAPSHOT_SHA256  /tmp/snapshot.tar.gz" | sha256sum -c - \
    && mkdir /snapshot \
    && tar -xzf /tmp/snapshot.tar.gz -C /snapshot \
    && test "$(find /snapshot -name '*.apk' -type f | wc -l | tr -d '[:space:]')" = "$FFMPEG_SNAPSHOT_APK_COUNT" \
    && apk verify /snapshot/main/x86_64/APKINDEX.tar.gz /snapshot/community/x86_64/APKINDEX.tar.gz /snapshot/main/x86_64/*.apk /snapshot/community/x86_64/*.apk

FROM node:24-alpine@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf

ARG SOURCE_SHA
LABEL org.opencontainers.image.revision=$SOURCE_SHA \
      org.opencontainers.image.source="https://github.com/meser-recovery/starter-package"

ENV NODE_ENV=production
WORKDIR /app

# One manifest binds the digest-pinned source image, Alpine package, architecture,
# exact native binary hashes and version used by the image and realistic CI load.
COPY ffmpeg-toolchain.env ./ffmpeg-toolchain.env
COPY tools/verify-ffmpeg-toolchain.mjs ./tools/verify-ffmpeg-toolchain.mjs
RUN --network=none --mount=type=bind,from=snapshot,source=/snapshot,target=/snapshot,ro set -a \
    && . ./ffmpeg-toolchain.env \
    && set +a \
    && test "$(apk --print-arch)" = "$FFMPEG_ARCH" \
    && apk --repositories-file /snapshot/repositories add --no-cache "ffmpeg=$FFMPEG_PACKAGE" \
    && node ./tools/verify-ffmpeg-toolchain.mjs \
    && mkdir -p /var/cache/meser-waveforms \
    && chown root:root /var/cache/meser-waveforms \
    && chmod 0770 /var/cache/meser-waveforms

ENV FFMPEG_BIN=/usr/bin/ffmpeg \
    FFPROBE_BIN=/usr/bin/ffprobe

COPY package.json ./
COPY src ./src

USER node
EXPOSE 8080
CMD ["node", "src/server.mjs"]
