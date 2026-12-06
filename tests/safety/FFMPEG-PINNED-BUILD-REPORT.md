# Pinned FFmpeg build blocker — independent of PR #66

## Reproduction on unchanged main

The existing `local-safety` job was dispatched against unmodified main commit `825152b488dddfabeefbcf0205b09b2a0d7915b2`: [run 47562079407](https://github.com/meser-recovery/starter-package/actions/runs/47562079407), job 145805419093. It failed in `Build and verify the canonical pinned FFmpeg toolchain`: APK offered `ffmpeg-8.1.4-r0` but the manifest requires `ffmpeg=8.1.3-r0`. The production-safety job was skipped. The Dockerfile, manifest, and toolchain verifier are identical between main and the original PR head.

With a Docker-capable machine, reproduce against the same immutable source without changing the checkout:

```sh
scratch=$(mktemp -d)
git archive 825152b488dddfabeefbcf0205b09b2a0d7915b2 gateway/audio-archive | tar -x -C "$scratch"
docker build --no-cache --platform linux/amd64 --build-arg SOURCE_SHA=825152b488dddfabeefbcf0205b09b2a0d7915b2 "$scratch/gateway/audio-archive"
rm -rf "$scratch"
```

Alternatively dispatch `gh workflow run safety-baseline.yml --ref main --repo meser-recovery/starter-package`; confirm the run's checked-out SHA before comparing results. Local Docker was unavailable in this environment; the main CI run above is the actual reproduction.

## Separate technical proposal; no delivery change made

Recover the **existing** 8.1.3-r0 package and its exact signed dependency set and signed APKINDEX from a retained, immutable Alpine repository snapshot, or first retain such a verified snapshot. Point an isolated scratch build at that snapshot, retain normal APK signature verification and the existing exact FFmpeg/ffprobe binary SHA-256 checks, and build twice without cache. Run `verify-ffmpeg-toolchain.mjs`, the realistic three-track waveform load and the existing DSP/waveform acceptance checks before proposing any change to the canonical delivery path. Do not adopt an unverified binary, remove the version pin, disable verification, or change DSP/waveform semantics.

As a transient lead, on 2026-12-05 the `x86_64` index at `https://eu.edge.kernel.org/alpine/v3.24/community/` reported `ffmpeg 8.1.3-r0`, and an HTTP HEAD for its package returned 200. This is an observation of a mutable mirror, not an immutable snapshot, a signature verification, or a successful image build. Other packages and dependencies may have moved. A mirror switch or creation of retained package infrastructure requires a separate reviewed decision before any canonical build configuration is changed.

No FFmpeg version, Dockerfile, dependency source, production service, or native semantics was changed as part of this PR.
