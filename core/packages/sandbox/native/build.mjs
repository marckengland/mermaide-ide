// Builds the Landlock helper (landlock-helper.c, task 3.8) for the Linux targets with the system
// C compiler: a static, stripped executable per architecture, so it runs on any Linux
// distribution the app does (no glibc version to match) and needs no npm dependency (R46).
//
//   core/dist/native/linux-x64/landlock-helper
//   core/dist/native/linux-arm64/landlock-helper
//
// `npm run build:core` calls this. On a Linux host the host's architecture is built with `cc`
// (or $CC), and that's required: without a C compiler the build fails (node-pty needs one on
// Linux anyway). The other architecture is built with a cross compiler when one is installed
// (x86_64-linux-gnu-gcc or aarch64-linux-gnu-gcc; Debian's gcc-x86-64-linux-gnu and
// gcc-aarch64-linux-gnu, or $MERMAIDE_CC_LINUX_X64 / $MERMAIDE_CC_LINUX_ARM64); with
// MERMAIDE_LANDLOCK_TARGETS=all a missing one fails the build too. On macOS and Windows nothing is
// built (those targets don't ship the helper), and a Linux app is built on Linux (bundle-core.mjs).
// Each output is checked to be a 64-bit little-endian ELF executable for its architecture, and
// written through a temporary file and a rename, so a running test never reads half a helper.
// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from "node:child_process";
import { mkdirSync, openSync, readSync, closeSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const LANDLOCK_SOURCE = join(dirname(fileURLToPath(import.meta.url)), "landlock-helper.c");
/** The Linux architectures Mermaide ships (Node's names). */
export const LANDLOCK_TARGETS = /** @type {const} */ (["x64", "arm64"]);
/** ELF e_machine for each: EM_X86_64 and EM_AARCH64. */
export const ELF_MACHINE = /** @type {const} */ ({ x64: 62, arm64: 183 });
export const CFLAGS = ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-D_FORTIFY_SOURCE=2", "-fstack-protector-strong", "-static", "-s"];

/**
 * @param {string} distDir core/dist
 * @param {"x64" | "arm64"} arch
 */
export const landlockHelperPath = (distDir, arch) => join(distDir, "native", `linux-${arch}`, "landlock-helper");

/**
 * The ELF machine of a 64-bit little-endian ELF file, or undefined when it isn't one.
 * @param {string} file
 * @returns {number | undefined}
 */
export function elfMachine(file) {
  const header = Buffer.alloc(20);
  const fd = openSync(file, "r");
  try {
    if (readSync(fd, header, 0, 20, 0) < 20) return undefined;
  } finally {
    closeSync(fd);
  }
  if (header.readUInt32BE(0) !== 0x7f454c46 || header[4] !== 2 || header[5] !== 1) return undefined;
  return header.readUInt16LE(18);
}

/**
 * The compiler for a target: the native one for the host's architecture, a cross compiler otherwise.
 * @param {"x64" | "arm64"} arch
 * @param {string} hostArch
 * @param {Readonly<Record<string, string | undefined>>} env
 */
export function compilerFor(arch, hostArch, env) {
  if (arch === hostArch) return { command: env.CC || "cc", native: true };
  const override = env[`MERMAIDE_CC_LINUX_${arch.toUpperCase()}`];
  return { command: override || (arch === "x64" ? "x86_64-linux-gnu-gcc" : "aarch64-linux-gnu-gcc"), native: false };
}

/** @param {string} command */
const runs = (command) => spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0;

/**
 * Build the helper for every Linux target this host can.
 * @param {{ distDir: string, platform?: NodeJS.Platform, hostArch?: string, env?: Readonly<Record<string, string | undefined>> }} options
 * @returns {{ built: string[], skipped: string[] }} what was built, and what wasn't and why
 */
export function buildLandlockHelpers({ distDir, platform = process.platform, hostArch = process.arch, env = process.env }) {
  if (platform !== "linux") return { built: [], skipped: [`landlock-helper: not built on ${platform} (only Linux targets ship it; they're built on Linux)`] };
  /** @type {string[]} */
  const built = [];
  /** @type {string[]} */
  const skipped = [];
  for (const arch of LANDLOCK_TARGETS) {
    const out = landlockHelperPath(distDir, arch);
    const { command, native } = compilerFor(arch, hostArch, env);
    if (!runs(command)) {
      // A stale helper from an earlier build mustn't be shipped in place of this source.
      rmSync(out, { force: true });
      const why = `landlock-helper linux-${arch}: no C compiler (${command})`;
      if (native || env.MERMAIDE_LANDLOCK_TARGETS === "all") throw new Error(`${why}. Install one (Debian/Ubuntu: build-essential${native ? "" : arch === "x64" ? ", gcc-x86-64-linux-gnu" : ", gcc-aarch64-linux-gnu"}).`);
      skipped.push(`${why}, skipped`);
      continue;
    }
    mkdirSync(dirname(out), { recursive: true });
    const partial = `${out}.${process.pid}.tmp`;
    const result = spawnSync(command, [...CFLAGS, "-o", partial, LANDLOCK_SOURCE], { encoding: "utf8" });
    if (result.status !== 0) {
      rmSync(partial, { force: true });
      throw new Error(`landlock-helper linux-${arch}: ${command} failed:\n${result.stderr || result.error?.message || ""}`);
    }
    const machine = elfMachine(partial);
    if (machine !== ELF_MACHINE[arch]) {
      rmSync(partial, { force: true });
      throw new Error(`landlock-helper linux-${arch}: ${command} made ELF machine ${machine ?? "none"}, not ${ELF_MACHINE[arch]}`);
    }
    renameSync(partial, out);
    built.push(`landlock-helper linux-${arch} (${command})`);
  }
  return { built, skipped };
}
