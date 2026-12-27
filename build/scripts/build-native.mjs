// Build native payloads and their complete source-based notice records offline.
// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot } from "./lib.mjs";
import { collectBundledNoticeEntries, reviewedLicenseText } from "../../core/bundled-notices.mjs";
import { cargoMetadata, cargoPath, extractNativeArchive, nativeEnv, nativeRoot, nodeGypPath, rustTarget, validateNativePreparation, verifyTreeSnapshot } from "./native-inputs.mjs";
import { buildOfflineNode, offlineNode } from "./windows-acp-node.mjs";
import { cargoNoticeEntries, cargoNoticePackages, nativeLicenseDocuments, nativeCopyrightComments } from "./native-licenses.mjs";
import { assertKeyringBindingLoads, assertNativeArchitecture, readNativeBuildRecord, sha256, writeNativeBuildRecord } from "./native-record.mjs";

function uniqueEntries(entries) {
  const map = new Map();
  for (const entry of entries) {
    const previous = map.get(entry.identity);
    if (previous && JSON.stringify(previous) !== JSON.stringify(entry)) throw new Error("Conflicting native source notices: " + entry.identity);
    map.set(entry.identity, entry);
  }
  return [...map.values()].sort((a, b) => a.identity.localeCompare(b.identity));
}

function excerpt(source, start, ending) {
  const from = source.indexOf(start), to = source.indexOf(ending, from);
  if (from < 0 || to < from || to - from > 16_384) throw new Error("Native embedded license block changed; review its source before building.");
  return source.slice(from, to + ending.length) + "\n";
}

function cppEntries(name, config) {
  const directory = join(nativeRoot, "sources", name), pkg = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  const entry = { identity: pkg.name + "@" + pkg.version, license: pkg.license, documents: nativeLicenseDocuments(directory) };
  const headerDirectory = join(directory, "node_modules", "node-addon-api");
  const header = { identity: "node-addon-api@" + config.sources[name].nodeAddonApi, license: "MIT", documents: nativeLicenseDocuments(headerDirectory) };
  const comments = nativeCopyrightComments(directory);
  entry.documents.push(...comments.filter((document) => name === "sqlite" ? !document.name.startsWith("deps/sqlite3/") : name !== "pty" || !document.text.includes("Taken from: tmux")));
  header.documents.push(...nativeCopyrightComments(headerDirectory));
  const entries = [entry, header];
  if (name === "pty") {
    const source = readFileSync(join(directory, "src", "unix", "pty.cc"), "utf8");
    entries.push({ identity: "tmux pty_getproc@node-pty-" + pkg.version, license: "ISC", documents: [{ name: "src/unix/pty.cc original notice", text: excerpt(source, "// Taken from: tmux", "\n\n") }] });
  }
  if (name === "sqlite") {
    const source = readFileSync(join(directory, "deps", "sqlite3", "sqlite3.c"), "utf8"), version = source.match(/^#define SQLITE_VERSION\s+"([^"]+)"/m)?.[1];
    if (!version) throw new Error("SQLite source version is missing.");
    entries.push({ identity: "SQLite@" + version, license: "blessing", documents: [{ name: "sqlite3.c original public-domain notice", text: excerpt(source, "/*\n** 2001 September 15", "*/") }, ...comments.filter((document) => document.name.startsWith("deps/sqlite3/"))] });
  }
  return entries;
}

function packageInfo(name) {
  return JSON.parse(readFileSync(join(repoRoot, "node_modules", name, "package.json"), "utf8"));
}

export function ptyNativeOutputs(platform, arch) {
  const files = platform === "win32"
    ? ["pty.node", "conpty.node", "conpty_console_list.node", "winpty-agent.exe", "winpty.dll"]
    : platform === "darwin" ? ["pty.node", "spawn-helper"] : ["pty.node"];
  return files.map((file) => [file, `node_modules/node-pty/prebuilds/${platform}-${arch}/${file}`]);
}

function nativeRecipes(config) {
  const platform = process.platform, arch = process.arch, metadata = {}, entries = [], binaries = [], cargoGraphs = {};
  const std = { identity: "Rust standard library@" + config.rust.version, license: "Apache-2.0 OR MIT", documents: config.rust.notices.map((pin) => ({ name: pin.file.split("/").at(-1), text: reviewedLicenseText(repoRoot, pin) })) };
  const node = { identity: "Node.js headers@" + config.node.version, license: "MIT", documents: [{ name: "LICENSE (official Node distribution)", text: reviewedLicenseText(repoRoot, config.node.license) }] };
  entries.push(std, node);
  const keyringPackage = `@napi-rs/keyring-${platform}-${arch}${platform === "linux" ? "-gnu" : platform === "win32" ? "-msvc" : ""}`;
  const keyringMain = packageInfo(keyringPackage).main;
  if (!/^[a-zA-Z0-9._-]+\.node$/.test(keyringMain)) throw new Error("Keyring package has an unsupported native entry path.");
  for (const name of ["keyring", "ripgrep"]) {
    const graph = cargoMetadata(name), packages = cargoNoticePackages(graph);
    metadata[name] = graph;
    const licenses = cargoNoticeEntries({ root: repoRoot, metadata: graph, projectDirectory: join(nativeRoot, "sources", name), rootLicense: name === "keyring" ? "MIT" : undefined });
    if (name === "ripgrep") {
      const sys = packages.find((pkg) => pkg.name === "pcre2-sys");
      if (!sys) throw new Error("Static PCRE2 source package is absent from the resolved graph.");
      const vendor = join(dirname(sys.manifest_path), "upstream"), header = readFileSync(join(vendor, "include", "pcre2.h"), "utf8");
      const major = header.match(/^#define PCRE2_MAJOR\s+(\d+)/m)?.[1], minor = header.match(/^#define PCRE2_MINOR\s+(\d+)/m)?.[1];
      const identity = `PCRE2@${major}.${minor}`, pin = JSON.parse(readFileSync(join(repoRoot, "build", "native", "embedded-licenses.json"), "utf8"))[identity];
      if (!pin) throw new Error("The compiled PCRE2 version has no reviewed original license: " + identity);
      const notices = nativeCopyrightComments(vendor);
      const pcre = { identity, license: pin.license, documents: [{ name: "LICENCE.md (upstream)", text: reviewedLicenseText(repoRoot, pin) }, ...notices.filter((document) => !document.name.startsWith("deps/sljit/"))] };
      const sljit = { identity: "SLJIT@PCRE2-" + major + "." + minor, license: "BSD-2-Clause", documents: notices.filter((document) => document.name.startsWith("deps/sljit/")) };
      if (!sljit.documents.length) throw new Error("The static PCRE2 JIT license is missing.");
      licenses.push(pcre, sljit);
    }
    entries.push(...licenses);
    const identities = new Map(packages.map((pkg) => [pkg.id, "cargo:" + pkg.name + "@" + pkg.version]));
    cargoGraphs[name] = packages.map((pkg) => ({ identity: identities.get(pkg.id), source: pkg.source ?? config.sources[name].url, manifestSha256: sha256(readFileSync(pkg.manifest_path)), features: graph.resolve.nodes.find((node) => node.id === pkg.id).features, dependencies: graph.resolve.nodes.find((node) => node.id === pkg.id).deps.filter((dep) => dep.dep_kinds.some((kind) => kind.kind === null || kind.kind === "build")).map((dep) => identities.get(dep.pkg)).sort() }));
    const destination = name === "keyring" ? `node_modules/${keyringPackage}/${keyringMain}` : `node_modules/@vscode/ripgrep-${platform}-${arch}/bin/rg${platform === "win32" ? ".exe" : ""}`;
    binaries.push({ name, file: "bin/" + (name === "keyring" ? "keyring.node" : platform === "win32" ? "rg.exe" : "rg"), destination, components: [...licenses.map((entry) => entry.identity), std.identity].sort() });
  }
  for (const name of ["sqlite", "pty", "watcher"]) {
    const licenses = cppEntries(name, config); entries.push(...licenses);
    const components = [...licenses.map((entry) => entry.identity), node.identity].sort();
    const outputs = name === "sqlite" ? [["better_sqlite3.node", `node_modules/better-sqlite3/prebuilds/${platform}-${arch}.node`]]
      : name === "watcher" ? [["watcher.node", `node_modules/@parcel/watcher-${platform}-${arch}${platform === "linux" ? "-glibc" : ""}/watcher.node`]]
        : ptyNativeOutputs(platform, arch);
    for (const [file, destination] of outputs) binaries.push({ name, produced: file, file: "bin/" + (name === "sqlite" ? "sqlite.node" : file), destination, components: file === "spawn-helper" ? [licenses[0].identity] : components });
  }
  if (platform === "win32") {
    const privacy = { identity: "Mermaide Windows private storage and attachment", license: "Apache-2.0", documents: [{ name: "LICENSE (Mermaide)", text: readFileSync(join(repoRoot, "LICENSE"), "utf8") }] };
    entries.push(privacy);
    if (arch === "x64") {
      const runtime = { ...node, identity: "Node.js offline ACP runtime@" + config.node.version, license: "MIT AND bundled third-party notices" };
      entries.push(runtime);
      binaries.push({ name: "offline-node", file: "bin/offline-node.exe.zst", destination: "node_modules/@mermaide/windows-private/offline-node.exe.zst", components: [privacy.identity, runtime.identity] });
    }
    binaries.push({ name: "windows-private", file: "bin/windows-private.node", destination: "node_modules/@mermaide/windows-private/windows-private.node", components: [privacy.identity, node.identity] });
  }
  return { entries: uniqueEntries(entries), binaries, cargoGraphs };
}

function normalizePaths(value) {
  return value.split(nativeRoot).join("$NATIVE_INPUTS").split(repoRoot).join("$REPOSITORY").split("\\").join("/");
}

/** WinPTY's Windows gyp action writes its version header next to the checked sources. */
export function buildWithWinptyVersionHeader(source, expectedSnapshot, compile) {
  const generated = ["deps", "winpty", "src", "gen"];
  const directory = join(source, ...generated), expectedDirectory = join(realpathSync(source), ...generated);
  const header = join(directory, "GenVersion.h");
  const existing = lstatSync(header, { throwIfNoEntry: false });
  try {
    compile();
  } finally {
    const output = lstatSync(header, { throwIfNoEntry: false });
    if (!existing && output) {
      if (!output.isFile() || realpathSync(directory) !== expectedDirectory) throw new Error("WinPTY generated its version header outside the expected build path.");
      unlinkSync(header);
    }
  }
  verifyTreeSnapshot(source, expectedSnapshot);
}

// Source-mode Core and extension tests load the same verified binary as the package.
function stageWindowsPrivateBinding(directory, record) {
  if (process.platform !== "win32") return;
  const files = ["bin/windows-private.node"];
  if (process.arch === "x64") files.push("bin/offline-node.exe.zst");
  for (const file of files) {
    const binary = record.binaries.find(entry => entry.file === file);
    if (!binary) throw new Error("Missing Windows native output " + file);
    const destination = join(repoRoot, binary.destination);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(directory, binary.file), destination);
    if (sha256(readFileSync(destination)) !== binary.sha256) throw new Error("Changed Windows native output " + file);
  }
}

/** Builds consume prepared archives, locks, and caches without license or dependency downloads. */
export function buildNativeArtifacts({ rebuild = false } = {}) {
  const { config, inputs, inputSha256 } = validateNativePreparation();
  const target = `${process.platform}-${process.arch}`, directory = join(nativeRoot, "targets", target);
  const recipes = nativeRecipes(config);
  if (!rebuild && existsSync(join(directory, "build-record.json"))) {
    const previous = JSON.parse(readFileSync(join(directory, "build-record.json"), "utf8"));
    if (previous.inputSha256 === inputSha256) {
      const record = readNativeBuildRecord({ directory, target, inputSha256 });
      if (sha256(readFileSync(join(directory, "source-inputs.json"))) !== record.provenanceSha256) throw new Error("Native source provenance changed; rebuild before staging.");
      if (JSON.stringify(record.binaries.map(({ destination, components }) => ({ destination, components }))) !== JSON.stringify(recipes.binaries.map(({ destination, components }) => ({ destination, components })))) throw new Error("Native component coverage changed; rebuild the native output record.");
      stageWindowsPrivateBinding(directory, record);
      return { directory, record };
    }
  }
  mkdirSync(join(directory, "bin"), { recursive: true });
  const compilationUnits = {};
  for (const name of ["keyring", "ripgrep"]) {
    const env = nativeEnv(); env.CARGO_TARGET_DIR = join(nativeRoot, "rust-target", name);
    // Rust 1.95's Mach-O strip can misalign LINKEDIT (rust-lang/rust#157750).
    // Keep symbols in this addon; the builder hash binds this setting to its provenance.
    if (process.platform === "darwin" && name === "keyring") env.CARGO_PROFILE_RELEASE_STRIP = "none";
    if (name === "ripgrep") {
      const revision = config.sources.ripgrep.url.match(/\/([a-f0-9]{40})$/)?.[1];
      if (!revision) throw new Error("Ripgrep source archive has no pinned revision.");
      env.RIPGREP_BUILD_GIT_HASH = revision.slice(0, 10);
    }
    const flags = ["--remap-path-prefix=" + nativeRoot + "=/mermaide/native-inputs", "--remap-path-prefix=" + repoRoot + "=/mermaide/source"];
    if (process.platform === "win32" && name === "ripgrep") flags.push("-C", "target-feature=+crt-static");
    env.CARGO_ENCODED_RUSTFLAGS = flags.join("\x1f");
    const args = ["build", "--manifest-path", join(nativeRoot, "sources", name, "Cargo.toml"), "--release", "--frozen", "--target", rustTarget()];
    if (name === "ripgrep") args.push("--features", "pcre2");
    execFileSync(cargoPath(), ["clean", "--manifest-path", join(nativeRoot, "sources", name, "Cargo.toml"), "--release", "--target", rustTarget()], { env, stdio: "inherit" });
    execFileSync(cargoPath(), args, { env, stdio: "inherit" });
    const produced = name === "ripgrep" ? process.platform === "win32" ? "rg.exe" : "rg" : process.platform === "darwin" ? "libnapi_keyring.dylib" : process.platform === "win32" ? "napi_keyring.dll" : "libnapi_keyring.so";
    cpSync(join(env.CARGO_TARGET_DIR, rustTarget(), "release", produced), join(directory, recipes.binaries.find((binary) => binary.name === name).file));
  }
  for (const name of ["sqlite", "pty", "watcher"]) {
    const source = join(nativeRoot, "sources", name), env = nativeEnv();
    if (config.sources[name].cxxflags) env.CXXFLAGS = config.sources[name].cxxflags;
    const args = [nodeGypPath(), "rebuild", "--release", "--nodedir=" + join(nativeRoot, "headers", "node-" + config.node.version), "--", "-Dforce_build=1"];
    if (process.platform !== "win32") args.push("-f", "make", "-f", "compile_commands_json");
    const compile = () => execFileSync(process.execPath, args, { cwd: source, env, stdio: "inherit" });
    if (process.platform === "win32" && name === "pty") buildWithWinptyVersionHeader(source, inputs.trees["sources/pty"], compile);
    else compile();
    const compileFile = join(source, "build", "Release", "compile_commands.json");
    compilationUnits[name] = { flags: config.sources[name].cxxflags ?? "", sources: existsSync(compileFile) ? JSON.parse(readFileSync(compileFile, "utf8")).map((unit) => ({ file: normalizePaths(unit.file), command: normalizePaths(unit.command) })) : readdirSync(join(source, "build")).filter((file) => file.endsWith(".vcxproj")).map((file) => ({ file, sha256: sha256(readFileSync(join(source, "build", file))) })) };
    for (const binary of recipes.binaries.filter((binary) => binary.name === name)) cpSync(join(source, "build", "Release", binary.produced), join(directory, binary.file));
  }
  if (process.platform === "win32") {
    const source = join(nativeRoot, "windows-private"), original = join(repoRoot, "core", "packages", "storage", "native", "windows-private");
    mkdirSync(source, { recursive: true });
    for (const name of ["binding.gyp", "windows-private.cc", "windows-acp.h"]) cpSync(join(original, name), join(source, name));
    let digest = "", archiveDigest = "";
    if (target === "win32-x64") {
      const runtime = buildOfflineNode({ pin: config.node, archive: join(nativeRoot, "archives", offlineNode.archive),
        extract: extractNativeArchive, env: nativeEnv(), output: join(directory, "bin", "offline-node.exe.zst") });
      compilationUnits["offline-node"] = runtime;
      digest = runtime.executableSha256;
      archiveDigest = runtime.archiveSha256;
    }
    // Bind the reviewed executable to the native guardian, not an adjacent editable manifest.
    writeFileSync(join(source, "offline-node.h"), '#define ACP_NODE_SHA256 "' + digest + '"\n#define ACP_ARCHIVE_SHA256 "' + archiveDigest + '"\n');
    execFileSync(process.execPath, [nodeGypPath(), "rebuild", "--release", "--nodedir=" + join(nativeRoot, "headers", "node-" + config.node.version)], { cwd: source, env: nativeEnv(), stdio: "inherit" });
    cpSync(join(source, "build", "Release", "windows-private.node"), join(directory, "bin", "windows-private.node"));
    compilationUnits["windows-private"] = readdirSync(join(source, "build")).filter(file => file.endsWith(".vcxproj")).map(file => ({ file, sha256: sha256(readFileSync(join(source, "build", file))) }));
  }
  for (const binary of recipes.binaries) {
    if (binary.name === "offline-node") {
      // buildOfflineNode checked the PE architecture before compression.
      if (sha256(readFileSync(join(directory, binary.file))) !== compilationUnits["offline-node"].archiveSha256)
        throw new Error("Offline interpreter archive changed during the native build.");
      continue;
    }
    assertNativeArchitecture(join(directory, binary.file), process.arch);
    if (binary.name === "keyring") assertKeyringBindingLoads(join(directory, binary.file));
    if (!binary.file.endsWith(".node")) chmodSync(join(directory, binary.file), 0o755);
  }
  const provenance = { inputs, pins: config, cargoGraphs: recipes.cargoGraphs, compilationUnits };
  writeFileSync(join(directory, "source-inputs.json"), JSON.stringify(provenance, null, 2) + "\n");
  const record = writeNativeBuildRecord({ directory, target, inputSha256, entries: recipes.entries, binaries: recipes.binaries.map(({ file, destination, components }) => ({ file, destination, components })) });
  record.provenanceSha256 = sha256(readFileSync(join(directory, "source-inputs.json")));
  writeFileSync(join(directory, "build-record.json"), JSON.stringify(record, null, 2) + "\n");
  stageWindowsPrivateBinding(directory, record);
  console.log("Built verified native outputs and notices for " + target);
  return { directory, record };
}

export function readCurrentNativeBuild() {
  const { inputSha256 } = validateNativePreparation(), target = `${process.platform}-${process.arch}`, directory = join(nativeRoot, "targets", target);
  const record = readNativeBuildRecord({ directory, target, inputSha256 });
  if (sha256(readFileSync(join(directory, "source-inputs.json"))) !== record.provenanceSha256) throw new Error("Native source provenance changed; rebuild before staging.");
  return { directory, record };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) buildNativeArtifacts({ rebuild: process.argv.includes("--rebuild") });
