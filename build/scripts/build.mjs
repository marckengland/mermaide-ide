#!/usr/bin/env node
// Build Mermaide from the pinned Code-OSS release (task 1.2):
//   fetch → patch → brand → npm ci → scrub telemetry → gulp vscode-<platform>-<arch>-min
// SPDX-License-Identifier: MIT
// Ported from VSCodium/vscodium@5a73682ca091082675b10c9dc3f348c1d824d94f build.sh and
// prepare_vscode.sh (MIT, see build/licenses/VSCodium.LICENSE), rewritten in Node. Changed:
// upstream's own .npmrc and gulp packaging task are used as is.
//
// Usage: node build/scripts/build.mjs [--skip-fetch] [--skip-install]
// Env:   MERMAIDE_BUILD_ROOT (work dir, default ~/.cache/mermaide-build),
//        MERMAIDE_TARGET_PLATFORM / MERMAIDE_TARGET_ARCH (default: this machine).
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildDir, log, npmCommand, readUpstream, run, target, vscodeDir, workRoot } from "./lib.mjs";

const args = new Set(process.argv.slice(2));
const { codeOss } = readUpstream();
const { platform, arch } = target();
const node = process.execPath;
const script = (name) => join(buildDir, "scripts", name);

const major = (version) => Number(version.split(".")[0]);
if (major(process.versions.node) !== major(codeOss.node)) {
  throw new Error(`Code-OSS ${codeOss.tag} builds with Node ${codeOss.node}; this is Node ${process.versions.node}. Use Node ${major(codeOss.node)}.x.`);
}

// The built-in extension and the Core are built from this repository's own node_modules, which
// `npm ci` in the repository root installs (Code-OSS's are installed below, in its checkout).
// Fail before the 10-minute fetch-and-compile rather than halfway through.
for (const name of ["esbuild", "vite"]) {
  if (!existsSync(join(buildDir, "..", "node_modules", name, "package.json"))) {
    throw new Error(`${name} isn't installed in this repository. Run \`npm ci\` in ${join(buildDir, "..")} first.`);
  }
}

const started = Date.now();
const step = (name) => log(`── ${name} (${((Date.now() - started) / 60000).toFixed(1)} min)`);

if (!args.has("--skip-fetch")) {
  step("fetch Code-OSS");
  run(node, [script("get-upstream.mjs")]);
}
step("apply patches");
run(node, [script("apply-patches.mjs")]);
step("brand");
run(node, [script("prepare.mjs")]);

const env = {
  ...process.env,
  // Electron and Playwright binaries are fetched by the gulp task and tests, not by npm.
  ELECTRON_SKIP_BINARY_DOWNLOAD: "1",
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
  NODE_OPTIONS: `--max-old-space-size=${process.env.MERMAIDE_MAX_OLD_SPACE ?? "8192"}`,
  VSCODE_QUALITY: "stable",
};
/**
 * npm's bundled node-gyp, in the standard Node layouts (lib/node_modules/npm on macOS and Linux,
 * node_modules/npm on Windows).
 */
function findNodeGyp() {
  const nodeDir = dirname(process.execPath);
  for (const npmDir of [join(nodeDir, "..", "lib", "node_modules", "npm"), join(nodeDir, "node_modules", "npm")]) {
    const gyp = join(npmDir, "node_modules", "node-gyp", "bin", "node-gyp.js");
    if (existsSync(gyp)) return gyp;
  }
  return undefined;
}

/**
 * Windows: the folder of the newest Windows SDK signtool.exe for this host. Code-OSS's win32
 * packaging runs `signtool verify` and `signtool remove` on the native modules before stamping
 * them with rcedit, and expects signtool on PATH, which the Windows SDK doesn't do for you.
 */
function findSigntoolDir(kitsBin, hostArch) {
  if (!existsSync(kitsBin)) return undefined;
  const numeric = (version) => version.split(".").map(Number);
  const versions = readdirSync(kitsBin)
    .filter((name) => /^10\.\d+\.\d+\.\d+$/.test(name))
    .sort((a, b) => {
      const [x, y] = [numeric(a), numeric(b)];
      return x.map((part, i) => part - y[i]).find((difference) => difference !== 0) ?? 0;
    })
    .reverse();
  const hostDir = hostArch === "arm64" ? "arm64" : "x64";
  return versions.map((version) => join(kitsBin, version, hostDir)).find((dir) => existsSync(join(dir, "signtool.exe")));
}

if (process.platform === "win32") {
  const kitsBin = join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Windows Kits", "10", "bin");
  const signtool = findSigntoolDir(kitsBin, process.arch);
  if (!signtool) throw new Error(`signtool.exe isn't in ${kitsBin}. Install the Windows 10 or 11 SDK (Visual Studio Installer, "Windows SDK").`);
  // A copied Windows environment keeps "Path" as the variable's name; replace it, don't add a second one.
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  env[pathKey] = `${signtool};${env[pathKey] ?? ""}`;
  log(`signtool: ${signtool}`);
}

if (!args.has("--skip-install")) {
  // Dozens of native modules build in parallel during npm ci, and each would download the
  // Electron headers at the same moment; under that load DNS lookups fail now and then.
  // Download them once, checksum-verified, into node-gyp's cache first.
  const gyp = findNodeGyp();
  if (gyp) {
    step(`Electron ${codeOss.electron} headers`);
    run(node, [gyp, "install", `--target=${codeOss.electron}`, "--dist-url=https://electronjs.org/headers"], { env });
  }
  step("npm ci");
  for (let attempt = 1; ; attempt++) {
    const result = run(npmCommand, ["ci", "--no-audit", "--no-fund"], { cwd: vscodeDir, env, allowFailure: true });
    if (result.status === 0) break;
    if (attempt === 3) throw new Error("npm ci failed 3 times");
    log(`npm ci failed (attempt ${attempt}); retrying`);
  }
}
step("verify security dependency behavior");
run(node, [script("security-regressions.mjs"), join(vscodeDir, "node_modules"), join(vscodeDir, "remote", "node_modules")]);
step("include original security dependency notices");
run(node, [script("security-notices.mjs")]);
step("scrub telemetry endpoints");
run(node, [script("scrub-telemetry.mjs")]);

const task = `vscode-${platform}-${arch}-min`;
step(`gulp ${task}`);
run(npmCommand, ["run", "gulp", task], { cwd: vscodeDir, env });
step("bundle the Agent Core");
run(node, [script("bundle-core.mjs")]);
step("bundle the matching remote server");
run(node, [script("remote-server.mjs")], { env });
step(`done: ${join(workRoot, `VSCode-${platform}-${arch}`)}`);
