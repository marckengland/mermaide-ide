#!/usr/bin/env node
// Put the Agent Core inside a built Mermaide (task 1.8): the pinned Node binary, the bundled
// Core (core/dist/mermaide.mjs), and its native dependencies with only this target's prebuilds
// (`stageCore`). The built-in extension starts it from <appRoot>/core.
// SPDX-License-Identifier: Apache-2.0
import { remoteBuildId } from "./remote-build-id.mjs";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectBundledNoticeEntries } from "../../core/bundled-notices.mjs";
import { readCurrentNativeBuild } from "./build-native.mjs";
import { assertKeyringBindingLoads } from "./native-record.mjs";
import { mergeNativeNoticeEntries } from "./native-licenses.mjs";
import { readNoticeEntries, writeNoticeArtifact } from "./notice-artifacts.mjs";
import { nodeBundleReady } from "./fetch-node.mjs";
import { assembleIdeNotices, electronNoticePath } from "./ide-notices.mjs";
import { ELF_MACHINE, elfMachine, landlockHelperPath } from "../../core/packages/sandbox/native/build.mjs";
import { buildDir, log, repoRoot, run, target, workRoot } from "./lib.mjs";

/** The Landlock helper's name next to mermaide.mjs (Linux targets), where @mermaide/sandbox looks for it. */
export const LANDLOCK_HELPER_FILE = "landlock-helper";

/** Code-OSS platform names → the Node download names used by build/node.json. */
export const nodeTarget = (platform, arch) => `${{ darwin: "darwin", linux: "linux", win32: "win" }[platform]}-${arch}`;

/** Where a packaged build keeps its `app` folder (vscode.env.appRoot). */
export function appRootOf(outDir, platform) {
  return platform === "darwin" ? join(outDir, "Mermaide.app", "Contents", "Resources", "app") : join(outDir, "resources", "app");
}

/** The files next to mermaide.mjs: the bundle, and the permission policy's shell grammar (WASM, the same for every target). */
export const CORE_FILES = ["ThirdPartyNotices.txt", "ThirdPartyNotices.json", "mermaide.mjs", "mermaide.mjs.map", "mermaide.mjs.LEGAL.txt", "plugin-host.mjs", "plugin-host.mjs.map", "plugin-host.mjs.LEGAL.txt", "web-tree-sitter.wasm", "tree-sitter-bash.wasm", "web-tree-sitter.LICENSE", "tree-sitter-bash.LICENSE"];

/** A package folder in the repository's node_modules, or a clear error when npm didn't install it for this target. */
function installed(name, why) {
  const dir = join(repoRoot, "node_modules", name);
  if (!existsSync(join(dir, "package.json"))) throw new Error(`${name} isn't in node_modules (${why}). Build each target on its own platform, after npm ci there.`);
  return dir;
}

/**
 * Put a runnable Core into `core` (next to where the Node binary goes): the bundle and its WASM,
 * the model catalog and its feed keys, and the native dependencies for `platform`-`arch` only
 * (design: each target ships its own prebuilds). Returns what it shipped, for the log.
 * - better-sqlite3: its loader and this target's Node-API prebuild.
 * - @napi-rs/keyring: its loader and the one platform package npm installed.
 * - node-pty (task 3.9, the shell's PTY): its lib and this target's addon and spawn-helper, from
 *   the package's prebuilds (macOS, Windows) or its node-gyp build (Linux, built on install).
 *   node-pty 1.1.0's tarball drops spawn-helper's executable bit; it's restored here.
 * - @parcel/watcher's addon package (the watcher's JS is in the bundle), glibc on Linux.
 * - @vscode/ripgrep's platform package, with the rg binary (grep and glob).
 * - Linux: the sandbox's Landlock helper for this architecture (core/dist/native/linux-<arch>/,
 *   built by build:core), as `landlock-helper` (0755).
 */
export function stageCore({ core, platform, arch }) {
  if (platform !== process.platform || arch !== process.arch) throw new Error("Build each native target on its own platform and architecture.");
  const native = readCurrentNativeBuild();
  const sourceEntries = readNoticeEntries(join(repoRoot, "core", "dist"));
  mkdirSync(core, { recursive: true });
  for (const file of CORE_FILES) cpSync(join(repoRoot, "core", "dist", file), join(core, file));
  // The JSON Schemas the config compiler validates against (task 4.1), the same for every target.
  cpSync(join(repoRoot, "core", "dist", "schemas"), join(core, "schemas"), { recursive: true });
  // The agents' prompt modules (the prompt library, task 4.4; 5.2 adds the rest).
  cpSync(join(repoRoot, "core", "dist", "prompts"), join(core, "prompts"), { recursive: true });
  // The model catalog (task 2.3) and the public keys its signed feed must verify against.
  cpSync(join(repoRoot, "catalog", "dist", "catalog.json"), join(core, "catalog.json"));
  cpSync(join(repoRoot, "catalog", "dist", "presets.json"), join(core, "presets.json"));
  const keys = join(repoRoot, "catalog", "keys");
  mkdirSync(join(core, "catalog-keys"), { recursive: true });
  if (existsSync(keys)) cpSync(keys, join(core, "catalog-keys"), { recursive: true, filter: (path) => !path.endsWith(".pem") || path.endsWith(".pub.pem") });
  const modules = join(core, "node_modules");

  const sqlite = installed("better-sqlite3", "a dependency of @mermaide/storage");
  const sqliteOut = join(modules, "better-sqlite3");
  mkdirSync(join(sqliteOut, "prebuilds"), { recursive: true });
  for (const entry of ["package.json", "LICENSE", "lib"]) cpSync(join(sqlite, entry), join(sqliteOut, entry), { recursive: true });
  const prebuild = `${platform}-${arch}.node`;
  // The reviewed source-built prebuild is copied below.

  // @napi-rs/keyring: its loader plus the one platform package npm installed for this machine.
  const napi = join(repoRoot, "node_modules", "@napi-rs");
  const keyringPlatform = readdirSync(napi).find((name) => name.startsWith(`keyring-${platform}-${arch}`) && !name.includes("musl"));
  if (!keyringPlatform) throw new Error(`@napi-rs/keyring has no native package for ${platform}-${arch} in node_modules`);
  for (const name of ["keyring", keyringPlatform]) cpSync(join(napi, name), join(modules, "@napi-rs", name), { recursive: true });

  cpSync(join(repoRoot, "core", "dist", "node_modules", "playwright-core"), join(modules, "playwright-core"), { recursive: true });
  const pty = installed("node-pty", "a dependency of @mermaide/tools");
  const ptyOut = join(modules, "node-pty");
  for (const entry of ["package.json", "LICENSE"]) cpSync(join(pty, entry), join(ptyOut, entry));
  cpSync(join(pty, "lib"), join(ptyOut, "lib"), { recursive: true, filter: (path) => !path.endsWith(".map") && !path.endsWith(".test.js") });
  const ptyNative = join("prebuilds", `${platform}-${arch}`);
  mkdirSync(join(ptyOut, ptyNative), { recursive: true });

  const watcherPlatform = `watcher-${platform}-${arch}${platform === "linux" ? "-glibc" : ""}`;
  cpSync(installed(`@parcel/${watcherPlatform}`, "an optional dependency of @parcel/watcher"), join(modules, "@parcel", watcherPlatform), { recursive: true });

  const ripgrep = `ripgrep-${platform}-${arch}`;
  cpSync(installed(`@vscode/${ripgrep}`, "an optional dependency of @vscode/ripgrep"), join(modules, "@vscode", ripgrep), { recursive: true });
  if (platform !== "win32") chmodSync(join(modules, "@vscode", ripgrep, "bin", "rg"), 0o755);
  const shipped = [`better-sqlite3 ${prebuild}`, `@napi-rs/${keyringPlatform}`, `node-pty ${ptyNative}`, `@parcel/${watcherPlatform}`, `@vscode/${ripgrep}`];
  if (platform === "win32") shipped.push("@mermaide/windows-private");

  // The sandbox's Landlock helper (task 3.8), built by build:core on a Linux host. Without it the
  // app would still sandbox with bubblewrap and seccomp, so a Linux target refuses to stage instead.
  if (platform === "linux") {
    if (arch !== "x64" && arch !== "arm64") throw new Error(`No Landlock helper target for linux-${arch}`);
    const helper = landlockHelperPath(join(repoRoot, "core", "dist"), arch);
    if (!existsSync(helper)) throw new Error(`The Landlock helper for linux-${arch} isn't built (${helper}). npm run build:core builds it on Linux: the host's architecture with cc, the other with a cross compiler (docs/sandbox.md).`);
    const machine = elfMachine(helper);
    if (machine !== ELF_MACHINE[arch]) throw new Error(`${helper} is ELF machine ${machine ?? "none"}, not linux-${arch}'s ${ELF_MACHINE[arch]}`);
    cpSync(helper, join(core, LANDLOCK_HELPER_FILE));
    chmodSync(join(core, LANDLOCK_HELPER_FILE), 0o755);
    shipped.push(`${LANDLOCK_HELPER_FILE} linux-${arch}`);
  }
  const names = ["@napi-rs/keyring", `@napi-rs/${keyringPlatform}`, `@parcel/${watcherPlatform}`, `@vscode/${ripgrep}`];
  const wrappers = collectBundledNoticeEntries({ root: repoRoot, inputs: names.map((name) => `node_modules/${name}/package.json`), overrides: JSON.parse(readFileSync(join(repoRoot, "core", "licenses", "sources.json"), "utf8")) });
  const entries = native.record.entries.map(({ identity, license, documents }) => ({ identity, license, documents: documents.map(({ name, text }) => ({ name, text })) }));
  const nativeReviews = {};
  for (const binary of native.record.binaries) {
    const destination = join(core, ...binary.destination.split("/"));
    mkdirSync(join(destination, ".."), { recursive: true });
    cpSync(join(native.directory, binary.file), destination);
    if (binary.file === "bin/keyring.node") assertKeyringBindingLoads(destination);
    if (platform !== "win32" && !destination.endsWith(".node")) chmodSync(destination, 0o755);
    nativeReviews[binary.destination] = { sha256: binary.sha256, components: binary.components, evidence: `NativeBuild.SOURCE.json; inputs ${native.record.inputSha256}; provenance ${native.record.provenanceSha256}` };
  }
  cpSync(join(native.directory, "source-inputs.json"), join(core, "NativeBuild.SOURCE.json"));
  writeNoticeArtifact({ directory: core, entries: mergeNativeNoticeEntries([...sourceEntries, ...wrappers, ...entries]), nativeReviews });
  return shipped;
}

function main() {
  const { platform, arch } = target();
  const outDir = join(workRoot, `VSCode-${platform}-${arch}`);
  const appRoot = appRootOf(outDir, platform);
  if (!existsSync(appRoot)) throw new Error(`No built app at ${appRoot}`);
  const node = process.execPath;

  run(node, [join(repoRoot, "core", "build.mjs")], { cwd: repoRoot });
  run(node, [join(repoRoot, "scripts", "catalog-build.mjs")], { cwd: repoRoot });
  const nodeName = nodeTarget(platform, arch);
  const executable = platform === "win32" ? "node.exe" : "node";
  const fetched = join(buildDir, "output", "node", nodeName, executable);
  const pinned = JSON.parse(readFileSync(join(buildDir, "node.json"), "utf8")).version;
  if (!nodeBundleReady(join(buildDir, "output", "node", nodeName), pinned, executable)) run(node, [join(buildDir, "scripts", "fetch-node.mjs"), nodeName], { cwd: repoRoot });

  const core = join(appRoot, "core");
  rmSync(core, { recursive: true, force: true });
  mkdirSync(core, { recursive: true });
  cpSync(fetched, join(core, executable));
  if (platform !== "win32") chmodSync(join(core, executable), 0o755);
  const natives = stageCore({ core, platform, arch });
  const native = readCurrentNativeBuild();
  const coreEntries = readNoticeEntries(core);
  const nativeReviews = Object.fromEntries(native.record.binaries.map((binary) => [binary.destination, { sha256: binary.sha256, components: binary.components, evidence: `NativeBuild.SOURCE.json; inputs ${native.record.inputSha256}; provenance ${native.record.provenanceSha256}` }]));
  const nodeLicense = readFileSync(join(buildDir, "output", "node", nodeName, "LICENSE"), "utf8");
  cpSync(join(buildDir, "output", "node", nodeName, "LICENSE"), join(core, "Node.LICENSE"));
  cpSync(join(buildDir, "output", "node", nodeName, "SOURCE.json"), join(core, "Node.SOURCE.json"));
  // Rebuild the inventory after copying Node and its full embedded-component license.
  writeNoticeArtifact({ directory: core, nativeReviews, entries: [...coreEntries, { identity: `Node.js@${pinned}`, license: "MIT AND bundled third-party licenses", documents: [{ name: "LICENSE", text: nodeLicense }] }] });
  const productPath = join(appRoot, "product.json"), product = JSON.parse(readFileSync(productPath, "utf8"));
  product.mermaideRemoteBuild = remoteBuildId(repoRoot);
  writeFileSync(productPath, JSON.stringify(product, null, 2) + "\n");
  assembleIdeNotices({ appRoot, electronLicense: electronNoticePath(appRoot, platform) });
  log(`Agent Core bundled into ${core} (Node ${pinned}; ${natives.join(", ")})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
