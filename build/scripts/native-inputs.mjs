// Acquisition and integrity checks for the approved native source builds.
// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot } from "./lib.mjs";
import { sha256 } from "./native-record.mjs";
import { offlineNode } from "./windows-acp-node.mjs";
import { reviewedLicenseText } from "../../core/bundled-notices.mjs";
import { cargoNoticePackages } from "./native-licenses.mjs";

export const nativeRoot = join(repoRoot, "build", "output", "native");
export const nativeConfig = () => JSON.parse(readFileSync(join(repoRoot, "build", "native", "sources.json"), "utf8"));
export const rustTarget = (platform = process.platform, arch = process.arch) => ({ "darwin-arm64": "aarch64-apple-darwin", "darwin-x64": "x86_64-apple-darwin", "linux-arm64": "aarch64-unknown-linux-gnu", "linux-x64": "x86_64-unknown-linux-gnu", "win32-arm64": "aarch64-pc-windows-msvc", "win32-x64": "x86_64-pc-windows-msvc" })[`${platform}-${arch}`];
export const toolchainRoot = () => join(repoRoot, "build", "output", "toolchains", `rust-${nativeConfig().rust.version}-${rustTarget()}`);
export const cargoPath = () => join(toolchainRoot(), "bin", process.platform === "win32" ? "cargo.exe" : "cargo");

export function nativeEnv() {
  const env = {};
  for (const name of ["HOME", "USERPROFILE", "SystemRoot", "SYSTEMROOT", "COMSPEC", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "PATHEXT", "PROCESSOR_ARCHITECTURE", "ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA", "APPDATA"]) if (process.env[name]) env[name] = process.env[name];
  env.PATH = [join(toolchainRoot(), "bin"), dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter);
  env.CARGO_HOME = join(nativeRoot, "cargo-home");
  env.CARGO_BUILD_JOBS = "4";
  env.CARGO_NET_OFFLINE = "true";
  env.GIT_CEILING_DIRECTORIES = nativeRoot;
  env.PCRE2_SYS_STATIC = "1";
  if (process.platform === "darwin") env.MACOSX_DEPLOYMENT_TARGET = "11.0";
  return env;
}

export function treeSnapshot(directory) {
  const files = [];
  function visit(folder) {
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = join(folder, entry.name), name = relative(directory, file).split("\\").join("/");
      if (name.split("/").includes(".git") || ["target", "build", "prebuilds"].includes(name.split("/")[0]) || name === "Cargo.lock") continue;
      if (entry.isDirectory()) visit(file);
      else if (entry.isSymbolicLink()) {
        const link = readlinkSync(file);
        const target = realpathSync(file), base = realpathSync(directory);
        if (target !== base && !target.startsWith(base + sep)) throw new Error("Native source symlink escapes its input tree: " + name);
        files.push({ path: name, symlink: link });
      } else {
        if (!entry.isFile()) throw new Error("Native input is not a regular source file: " + name);
        files.push({ path: name, sha256: sha256(readFileSync(file)) });
      }
      if (files.length > 100_000) throw new Error("Native input tree exceeds its limit.");
    }
  }
  visit(directory);
  return sha256(JSON.stringify(files));
}

export function verifyTreeSnapshot(directory, expected) {
  if (treeSnapshot(directory) !== expected) throw new Error("Prepared native source changed; run npm run native:prepare to restore verified inputs: " + directory);
}

export function cargoMetadata(name, offline = true) {
  const source = join(nativeRoot, "sources", name), env = nativeEnv();
  env.CARGO_NET_OFFLINE = offline ? "true" : "false";
  const args = ["metadata", "--manifest-path", join(source, "Cargo.toml"), "--locked", "--format-version", "1", "--filter-platform", rustTarget()];
  if (offline) args.push("--offline");
  if (name === "ripgrep") args.push("--features", "pcre2");
  return JSON.parse(execFileSync(cargoPath(), args, { env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
}

function toolSnapshot() {
  const root = toolchainRoot(), files = [];
  for (const folder of ["bin", "lib", `lib/rustlib/${rustTarget()}/lib`]) {
    for (const name of readdirSync(join(root, folder)).sort()) {
      const file = join(root, folder, name);
      if (lstatSync(file).isFile()) files.push({ path: folder + "/" + name, sha256: sha256(readFileSync(file)) });
    }
  }
  return sha256(JSON.stringify(files));
}

export function nodeGypPath() {
  const nodeDirectory = dirname(process.execPath);
  const npmGyp = ["node_modules", "npm", "node_modules", "node-gyp", "bin", "node-gyp.js"];
  const candidates = [
    process.env.npm_config_node_gyp,
    process.env.npm_execpath && join(dirname(process.env.npm_execpath), "..", "node_modules", "node-gyp", "bin", "node-gyp.js"),
    join(nodeDirectory, ...npmGyp),
    join(nodeDirectory, "..", "lib", ...npmGyp),
  ];
  const found = candidates.find((file) => file && existsSync(file));
  if (!found) throw new Error("The Node 24 npm installation must include node-gyp.");
  return resolve(found);
}

function headerDependencyVersion(name) {
  const packageName = { sqlite: "better-sqlite3", pty: "node-pty", watcher: "@parcel/watcher" }[name];
  const require = createRequire(join(repoRoot, "node_modules", packageName, "package.json"));
  return JSON.parse(readFileSync(require.resolve("node-addon-api/package.json"), "utf8")).version;
}

export function validateNativePreparation() {
  const config = nativeConfig(), target = `${process.platform}-${process.arch}`;
  const file = join(nativeRoot, "prepared", target + ".json");
  if (!existsSync(file)) throw new Error("Native build inputs are not prepared. Run npm run native:prepare first.");
  const prepared = JSON.parse(readFileSync(file, "utf8"));
  if (prepared.configSha256 !== sha256(JSON.stringify(config)) || prepared.target !== target || config.node.version !== JSON.parse(readFileSync(join(repoRoot, "build", "node.json"), "utf8")).version) throw new Error("Native input pins changed. Run npm run native:prepare.");
  for (const [name, pin] of Object.entries(config.sources)) {
    if (pin.package && JSON.parse(readFileSync(join(repoRoot, "node_modules", pin.package, "package.json"), "utf8")).version !== (pin.npmVersion ?? pin.version)) throw new Error("Native source pin no longer matches its npm package: " + name);
    if (pin.nodeAddonApi && pin.nodeAddonApi !== headerDependencyVersion(name)) throw new Error("Native Node addon API pin no longer matches the npm lock: " + name);
  }
  for (const [directory, expected] of Object.entries(prepared.trees)) verifyTreeSnapshot(join(nativeRoot, directory), expected);
  if (toolSnapshot() !== prepared.toolSha256) throw new Error("Prepared Rust toolchain changed. Run npm run native:prepare.");
  const installedNotices = join(toolchainRoot(), "share", "doc", "rust", "COPYRIGHT-library.html");
  if (sha256(readFileSync(installedNotices)) !== config.rust.notices[0].sha256) throw new Error("Rust standard-library copyright inventory does not match the reviewed target toolchain.");
  const locks = {};
  for (const name of ["keyring", "ripgrep"]) {
    const lock = readFileSync(join(repoRoot, "build", "native", "locks", name + ".Cargo.lock"));
    if (!lock.equals(readFileSync(join(nativeRoot, "sources", name, "Cargo.lock")))) throw new Error("Native Cargo.lock changed: " + name);
    locks[name] = sha256(lock);
  }
  const overrideFile = join(repoRoot, "build", "native", "license-overrides.json");
  const overrides = JSON.parse(readFileSync(overrideFile, "utf8"));
  for (const pin of [...config.rust.notices, config.node.license, ...Object.values(overrides)]) reviewedLicenseText(repoRoot, pin);
  const paths = ["build/scripts/native-inputs.mjs", "build/scripts/native-licenses.mjs", "build/scripts/native-record.mjs", "build/scripts/build-native.mjs", "build/native/license-overrides.json", "build/native/embedded-licenses.json", "core/bundled-notices.mjs", "scripts/check-licenses.mjs", "scripts/lib/spdx.mjs", "scripts/license-policy.json"];
  if (process.platform === "win32") paths.push("core/packages/storage/native/windows-private/binding.gyp", "core/packages/storage/native/windows-private/windows-private.cc", "core/packages/storage/native/windows-private/windows-acp.h", "LICENSE");
  if (target === "win32-x64") {
    paths.push("build/scripts/windows-acp-node.mjs");
    const source = join(nativeRoot, "archives", offlineNode.archive);
    if (config.node.version !== offlineNode.version || !existsSync(source) || sha256(readFileSync(source)) !== offlineNode.sha256)
      throw new Error("Missing or changed offline ACP Node source. Review the source pin and run npm run native:prepare.");
  }
  const builderFiles = paths.map((name) => ({ name, sha256: sha256(readFileSync(join(repoRoot, name))) }));
  const gyp = nodeGypPath(), gypVersion = JSON.parse(readFileSync(join(dirname(gyp), "..", "package.json"), "utf8")).version;
  let compiler;
  if (process.platform === "win32") {
    const vswhere = join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft Visual Studio", "Installer", "vswhere.exe");
    const installations = JSON.parse(execFileSync(vswhere, ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-format", "json"], { encoding: "utf8" }));
    const installed = installations[0];
    if (!installed) throw new Error("Visual Studio C++ build tools are required for native source builds.");
    compiler = { visualStudio: installed.installationVersion, tools: readFileSync(join(installed.installationPath, "VC", "Auxiliary", "Build", "Microsoft.VCToolsVersion.default.txt"), "utf8").trim() };
  } else compiler = execFileSync("cc", ["--version"], { encoding: "utf8", env: nativeEnv() }).split("\n")[0];
  const inputs = { version: 1, target, configSha256: prepared.configSha256, trees: prepared.trees, toolSha256: prepared.toolSha256, locks, builderFiles, nodeGyp: { version: gypVersion, sha256: sha256(readFileSync(gyp)) }, compiler };
  return { config, prepared, inputs, inputSha256: sha256(JSON.stringify(inputs)) };
}

async function archive(pin, name) {
  const file = join(nativeRoot, "archives", name);
  if (!existsSync(file) || sha256(readFileSync(file)) !== pin.sha256) {
    for (let attempt = 1; ; attempt++) {
      console.log(`Downloading pinned native input ${name} (attempt ${attempt}/2).`);
      let bytes;
      try {
        const response = await fetch(pin.url, { signal: AbortSignal.timeout(180_000) });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`HTTP ${response.status}`);
        }
        bytes = Buffer.from(await response.arrayBuffer());
      } catch (error) {
        if (attempt === 2) throw new Error(`Native source download failed for ${name}.`, { cause: error });
        console.warn(`Native input download failed for ${name}. Retrying.`);
        continue;
      }
      if (bytes.length > 256 * 1024 * 1024 || sha256(bytes) !== pin.sha256) throw new Error("Native source archive checksum mismatch: " + name);
      writeFileSync(file, bytes);
      break;
    }
  }
  return file;
}

export function extractNativeArchive(file, directory, excludedEntry) {
  rmSync(directory, { recursive: true, force: true }); mkdirSync(directory, { recursive: true });
  console.log(`Extracting verified native input ${basename(file)}.`);
  const windows = process.platform === "win32";
  const sevenZip = windows && file.endsWith(".tar.xz") ? process.env.MERMAIDE_NATIVE_7ZIP : undefined;
  let scratch, input = file;
  try {
    if (sevenZip) {
      if (!isAbsolute(sevenZip) || !existsSync(sevenZip)) throw new Error("Native XZ extraction requires the configured 7-Zip executable.");
      // Decode XZ separately on Windows Server 2022, where the system tar stalled on the Rust archive.
      scratch = mkdtempSync(join(dirname(directory), "native-xz-"));
      input = join(scratch, "archive.tar");
      const output = openSync(input, "wx");
      try {
        console.log(`Decompressing ${basename(file)} with 7-Zip.`);
        execFileSync(sevenZip, ["x", "-txz", "-so", "-bso0", "-bsp0", file], { stdio: ["ignore", output, "inherit"], timeout: 180_000 });
      } finally { closeSync(output); }
    }
    const args = ["-xf", input, "-C", directory, "--strip-components=1"];
    if (excludedEntry) args.push("--exclude=" + excludedEntry);
    execFileSync(windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar", args, { stdio: "inherit" });
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

export async function prepareNativeInputs() {
  const config = nativeConfig(), triple = rustTarget();
  if (!triple) throw new Error("Unsupported native build host.");
  mkdirSync(join(nativeRoot, "archives"), { recursive: true });
  const target = `${process.platform}-${process.arch}`, prefix = toolchainRoot();
  if (target === "win32-x64") await archive(offlineNode, offlineNode.archive);
  for (const [component, pin] of Object.entries(config.rust.components[triple])) {
    const file = await archive(pin, `${component}-${triple}.tar.xz`), unpacked = join(nativeRoot, "install", component);
    extractNativeArchive(file, unpacked);
    console.log(`Installing pinned Rust component ${component} for ${triple}.`);
    execFileSync("sh", [join(unpacked, "install.sh"), "--prefix=" + prefix.split("\\").join("/"), "--disable-ldconfig"], { stdio: "inherit" });
  }
  const actual = execFileSync(join(prefix, "bin", process.platform === "win32" ? "rustc.exe" : "rustc"), ["--version"], { encoding: "utf8" });
  if (!actual.startsWith("rustc " + config.rust.version + " ")) throw new Error("Native Rust version mismatch.");
  for (const [name, pin] of Object.entries(config.sources)) {
    // Windows tar can create a directory symlink as a file symlink. The top-level
    // Homebrew alias is packaging metadata. Keep its target and snapshot all extracted sources.
    const excludedEntry = process.platform === "win32" && name === "ripgrep" ? `ripgrep-${new URL(pin.url).pathname.split("/").at(-1)}/HomebrewFormula` : undefined;
    extractNativeArchive(await archive(pin, name + ".tar.gz"), join(nativeRoot, "sources", name), excludedEntry);
    rmSync(join(nativeRoot, "sources", name, "prebuilds"), { recursive: true, force: true });
    if (["keyring", "ripgrep"].includes(name)) cpSync(join(repoRoot, "build", "native", "locks", name + ".Cargo.lock"), join(nativeRoot, "sources", name, "Cargo.lock"));
  }
  const nodeHeadersKey = "headers/node-" + config.node.version;
  const nodeHeaders = join(nativeRoot, nodeHeadersKey);
  extractNativeArchive(await archive(config.node, "node-headers.tar.gz"), nodeHeaders);
  if (process.platform === "win32") {
    // With --nodedir, node-gyp links against Release/node.lib inside the supplied headers tree.
    const library = await archive(config.node.windowsImportLibraries[process.arch], `node-${config.node.version}-${target}.lib`);
    const release = join(nodeHeaders, "Release");
    mkdirSync(release, { recursive: true });
    cpSync(library, join(release, "node.lib"));
  }
  for (const [version, pin] of Object.entries(config.headers)) extractNativeArchive(await archive(pin, "node-addon-api-" + version + ".tgz"), join(nativeRoot, "headers", "node-addon-api-" + version));
  for (const [name, pin] of Object.entries(config.sources)) if (pin.nodeAddonApi) {
    const destination = join(nativeRoot, "sources", name, "node_modules", "node-addon-api");
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(nativeRoot, "headers", "node-addon-api-" + pin.nodeAddonApi), destination, { recursive: true });
  }
  const trees = {};
  for (const name of Object.keys(config.sources)) trees["sources/" + name] = treeSnapshot(join(nativeRoot, "sources", name));
  trees[nodeHeadersKey] = treeSnapshot(nodeHeaders);
  for (const name of ["keyring", "ripgrep"]) {
    const env = nativeEnv(); env.CARGO_NET_OFFLINE = "false";
    execFileSync(cargoPath(), ["fetch", "--manifest-path", join(nativeRoot, "sources", name, "Cargo.toml"), "--locked"], { env, stdio: "inherit" });
    for (const pkg of cargoNoticePackages(cargoMetadata(name))) {
      const directory = dirname(pkg.manifest_path), key = relative(nativeRoot, directory).split("\\").join("/");
      if (key.startsWith("../") || key === "..") throw new Error("Cargo source escaped the isolated native input cache.");
      trees[key] = treeSnapshot(directory);
    }
  }
  mkdirSync(join(nativeRoot, "prepared"), { recursive: true });
  writeFileSync(join(nativeRoot, "prepared", target + ".json"), JSON.stringify({ version: 1, target, configSha256: sha256(JSON.stringify(config)), trees, toolSha256: toolSnapshot() }, null, 2) + "\n");
  console.log("Prepared verified native inputs for " + target + ". Native builds now run offline.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await prepareNativeInputs();
