import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const source = resolve(import.meta.dirname, "../../gateway/audio-archive/tools/prepare-ffmpeg-snapshot.sh");
const sha = data => createHash("sha256").update(data).digest("hex");
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "snapshot preflight "));
  mkdirSync(join(root, "tools"));
  const script = join(root, "tools/prepare-ffmpeg-snapshot.sh");
  copyFileSync(source, script); chmodSync(script, 0o755);
  const data = Buffer.from("snapshot fixture");
  const file = join(root, "backup.tar.gz"); writeFileSync(file, data);
  const manifest = hash => writeFileSync(join(root, "ffmpeg-toolchain.env"),
    `FFMPEG_SNAPSHOT_URL=https://github.com/meser-recovery/starter-package/releases/download/test/snapshot.tar.gz\nFFMPEG_SNAPSHOT_SIZE=${data.length}\nFFMPEG_SNAPSHOT_SHA256=${hash}\n`);
  manifest(sha(data));
  const run = (args, env = {}) => spawnSync("bash", [script, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
  return { root, data, file, manifest, run };
}

test("snapshot preflight accepts an exact backup and rejects incorrect content, hash, missing files and unavailable download", () => {
  const f = fixture();
  try {
    let result = f.run(["--from-file", f.file]); assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readFileSync(join(f.root, ".ffmpeg-snapshot/snapshot.tar.gz")), f.data);
    f.manifest("0".repeat(64)); result = f.run(["--from-file", f.file]);
    assert.notEqual(result.status, 0); assert.match(result.stderr, /SHA-256 mismatch/);
    f.manifest(sha(f.data)); const corrupt = Buffer.from(f.data); corrupt[0] ^= 1; writeFileSync(f.file, corrupt);
    result = f.run(["--from-file", f.file]); assert.notEqual(result.status, 0); assert.match(result.stderr, /SHA-256 mismatch/);
    assert.deepEqual(readFileSync(join(f.root, ".ffmpeg-snapshot/snapshot.tar.gz")), f.data);
    result = f.run(["--from-file", join(f.root, "missing")]); assert.notEqual(result.status, 0); assert.match(result.stderr, /source archive missing/);
    const link = join(f.root, "link"); symlinkSync(f.file, link);
    result = f.run(["--from-file", link]); assert.notEqual(result.status, 0); assert.match(result.stderr, /unsafe/);
    const bin = join(f.root, "bin"); mkdirSync(bin); writeFileSync(join(bin, "curl"), "#!/bin/sh\nexit 22\n", { mode: 0o755 });
    result = f.run([], { PATH: `${bin}:${process.env.PATH}` });
    assert.notEqual(result.status, 0); assert.match(result.stderr, /snapshot download failed/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
