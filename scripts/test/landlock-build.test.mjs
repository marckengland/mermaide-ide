// The Landlock helper's build (core/packages/sandbox/native/build.mjs, task 3.8). The compile
// itself runs in check:linux (Docker) and CI; these cover the choices around it on any OS.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildLandlockHelpers, compilerFor, ELF_MACHINE, elfMachine, landlockHelperPath } from "../../core/packages/sandbox/native/build.mjs";

test("the host's architecture uses cc (or $CC); the other one Debian's cross compiler (or its override)", () => {
  assert.deepEqual(compilerFor("arm64", "arm64", {}), { command: "cc", native: true });
  assert.deepEqual(compilerFor("x64", "x64", { CC: "clang" }), { command: "clang", native: true });
  assert.deepEqual(compilerFor("x64", "arm64", {}), { command: "x86_64-linux-gnu-gcc", native: false });
  assert.deepEqual(compilerFor("arm64", "x64", {}), { command: "aarch64-linux-gnu-gcc", native: false });
  assert.deepEqual(compilerFor("arm64", "x64", { MERMAIDE_CC_LINUX_ARM64: "/opt/cross/gcc" }), { command: "/opt/cross/gcc", native: false });
});

test("elfMachine reads a 64-bit little-endian ELF header's machine, and nothing else", () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-elf-"));
  try {
    const header = Buffer.alloc(64);
    header.writeUInt32BE(0x7f454c46, 0);
    header[4] = 2; // ELFCLASS64
    header[5] = 1; // little-endian
    header.writeUInt16LE(ELF_MACHINE.arm64, 18);
    writeFileSync(join(dir, "arm64"), header);
    assert.equal(elfMachine(join(dir, "arm64")), 183);
    header[4] = 1; // ELFCLASS32
    writeFileSync(join(dir, "elf32"), header);
    assert.equal(elfMachine(join(dir, "elf32")), undefined);
    writeFileSync(join(dir, "script"), "#!/bin/sh\nexit 0\n");
    assert.equal(elfMachine(join(dir, "script")), undefined);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("nothing is built off Linux; on Linux a missing native compiler fails, and a missing cross compiler only with MERMAIDE_LANDLOCK_TARGETS=all", () => {
  const dist = mkdtempSync(join(tmpdir(), "mermaide-landlock-dist-"));
  try {
    assert.deepEqual(buildLandlockHelpers({ distDir: dist, platform: "darwin" }).built, []);
    const missing = { CC: "/nonexistent/cc", MERMAIDE_CC_LINUX_X64: "/nonexistent/x64-gcc", MERMAIDE_CC_LINUX_ARM64: "/nonexistent/arm64-gcc" };
    // x64 is built first: on an x64 host that's the native compiler, so its absence fails.
    assert.throws(() => buildLandlockHelpers({ distDir: dist, platform: "linux", hostArch: "x64", env: missing }), /linux-x64: no C compiler \(\/nonexistent\/cc\)/);
    // On an arm64 host x64 needs the cross compiler: required with MERMAIDE_LANDLOCK_TARGETS=all.
    assert.throws(() => buildLandlockHelpers({ distDir: dist, platform: "linux", hostArch: "arm64", env: { ...missing, MERMAIDE_LANDLOCK_TARGETS: "all" } }), /linux-x64: no C compiler \(\/nonexistent\/x64-gcc\)/);
    // Without it, x64 is skipped, and a stale x64 helper from an earlier build is removed, not
    // shipped; then arm64's native compiler is missing, which fails.
    const stale = landlockHelperPath(dist, "x64");
    mkdirSync(dirname(stale), { recursive: true });
    writeFileSync(stale, "stale");
    assert.throws(() => buildLandlockHelpers({ distDir: dist, platform: "linux", hostArch: "arm64", env: missing }), /linux-arm64: no C compiler \(\/nonexistent\/cc\)/);
    assert.equal(existsSync(stale), false);
  } finally {
    rmSync(dist, { recursive: true });
  }
});
