# Pinned FFmpeg build snapshot

The Gateway requires the exact digest-pinned base image and FFmpeg/ffprobe
versions and hashes in `ffmpeg-toolchain.env`. Alpine's live repositories do not
retain old versions. The same manifest pins the URL, size and SHA-256 of the
signed x86_64 package snapshot. The snapshot contains 105 packages and both
original signed Alpine indexes; it is not a general Alpine mirror.

Before any direct `docker build` or `docker compose build`, run:

```sh
gateway/audio-archive/tools/prepare-ffmpeg-snapshot.sh
```

The helper downloads the Release asset over HTTPS into a temporary file and
checks the exact size and SHA-256 before publishing the local build input. The
Dockerfile independently repeats those checks, verifies the APK signatures with
the base image's Alpine keys, and installs only from the local indexes with
networking disabled. The snapshot exists only in an intermediate build stage,
not in the runtime image or source archive. CI performs the preparation before
its build; `service/tools/create-release.sh` verifies a prepared copy or fetches
it if absent. Source packaging remains commit-backed and contains no APKs.

When the Release is unavailable, explicitly provide an independently retained
backup copy:

```sh
gateway/audio-archive/tools/prepare-ffmpeg-snapshot.sh --from-file /path/to/backup/ffmpeg-snapshot.tar.gz
```

The same size and hash checks apply. Then run the normal build or Compose build.
There is no fallback to a live Alpine mirror. Retain the snapshot and its backup
in separate failure domains; two copies on one disk are not an independent
backup. Image-based disaster recovery continues to restore the reviewed image
archives without building or fetching packages. Rebuilding from source requires
the verified snapshot described above.

Two builds can have matching native binaries and installed package contents
while OCI image IDs differ due to timestamps and build metadata. The snapshot
pins build inputs; it does not by itself guarantee byte-identical OCI images.
