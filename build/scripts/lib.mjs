// Shared helpers for the Code-OSS build (task 1.2).
// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const buildDir = join(repoRoot, "build");
const sourceRepository = "marckengland/mermaide-ide";
export const sourceRepositoryUrl = `https://github.com/${sourceRepository}`;

/** Where the Code-OSS checkout, node_modules, and outputs live. Kept out of the repo: it grows to tens of GB. */
export const workRoot = process.env.MERMAIDE_BUILD_ROOT ?? join(homedir(), ".cache", "mermaide-build");
export const vscodeDir = join(workRoot, "vscode");

/**
 * The variables that make `home` a child process's home folder, as `os.homedir()` reads it:
 * HOME on macOS and Linux, USERPROFILE on Windows.
 * @param {string} home
 */
export const homeEnv = (home) => ({ HOME: home, USERPROFILE: home });

/** @returns {{ codeOss: { repository: string, tag: string, commit: string, released: string, electron: string, node: string } }} */
export function readUpstream() {
  const upstream = JSON.parse(readFileSync(join(buildDir, "upstream.json"), "utf8"));
  const { codeOss } = upstream;
  if (!/^[0-9a-f]{40}$/.test(codeOss?.commit ?? "")) throw new Error("build/upstream.json: codeOss.commit must be a full 40-character SHA");
  return upstream;
}

/** Values substituted into the patches (the same placeholders VSCodium's patches use). */
export const placeholders = {
  APP_NAME: "Mermaide",
  APP_NAME_LC: "mermaide",
  BINARY_NAME: "mermaide",
  GLOBAL_DIRNAME: "mermaide",
  ORG_NAME: "Mermaide",
  GH_REPO_PATH: sourceRepository,
  ASSETS_REPOSITORY: sourceRepository,
  TUNNEL_APP_NAME: "mermaide-tunnel",
};

/** Platform and architecture names as Code-OSS's gulp tasks spell them. */
export function target() {
  const platform = { darwin: "darwin", linux: "linux", win32: "win32" }[process.platform];
  const arch = { arm64: "arm64", x64: "x64" }[process.arch];
  if (!platform || !arch) throw new Error(`Unsupported build host ${process.platform}-${process.arch}`);
  return { platform: process.env.MERMAIDE_TARGET_PLATFORM ?? platform, arch: process.env.MERMAIDE_TARGET_ARCH ?? arch };
}

/**
 * Run a command without a shell (arguments are never interpolated into a command line).
 * Throws with the command and exit status on failure.
 * @param {string} command
 * @param {readonly string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, capture?: boolean, allowFailure?: boolean }} [options]
 */
export function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: "utf8",
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    maxBuffer: 256 * 1024 * 1024,
    shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(command),
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !options.allowFailure) {
    const detail = options.capture ? `\n${result.stderr ?? ""}` : "";
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status}${detail}`);
  }
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";

export const log = (message) => process.stdout.write(`[mermaide-build] ${message}\n`);
