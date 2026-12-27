import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildWithWinptyVersionHeader } from "../../build/scripts/build-native.mjs";
import { offlineLibuv, offlineNode, windowsEntropySource } from "../../build/scripts/windows-acp-node.mjs";
import { extractNativeArchive, treeSnapshot, verifyTreeSnapshot } from "../../build/scripts/native-inputs.mjs";

test("offline ACP pins Core's Node source version and refuses unknown libuv input", () => {
  const node = JSON.parse(readFileSync(new URL("../../build/node.json", import.meta.url), "utf8"));
  assert.equal(offlineNode.version, node.version);
  assert.equal(offlineNode.url, "https://nodejs.org/dist/v" + node.version + "/node-v" + node.version + ".tar.gz");
  for (const hash of [offlineNode.sha256, offlineNode.winsock, offlineNode.patched]) assert.match(hash, /^[0-9a-f]{64}$/);
  assert.notEqual(offlineNode.winsock, offlineNode.patched);
  assert.throws(() => offlineLibuv(Buffer.from("void uv__winsock_init(void) {}")), /Unreviewed/);
  assert.throws(() => windowsEntropySource(Buffer.from("unknown entropy source")), /Unreviewed/);
});

test("standalone Node finds node-gyp next to the Windows Node executable", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "native-node-gyp-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const gyp = path.join(directory, "node_modules/npm/node_modules/node-gyp/bin/node-gyp.js");
  mkdirSync(path.dirname(gyp), { recursive: true });
  writeFileSync(gyp, "// bundled node-gyp fixture\n");
  const inputs = new URL("../../build/scripts/native-inputs.mjs", import.meta.url);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(npm_config_node_gyp|npm_execpath)$/i.test(name)));
  const script = `import { nodeGypPath } from ${JSON.stringify(inputs.href)};
    process.execPath = ${JSON.stringify(path.join(directory, "node.exe"))};
    console.log(nodeGypPath());`;
  assert.equal(execFileSync(process.execPath, ["--input-type=module", "--eval", script], { env, encoding: "utf8" }).trim(), gyp);
});

test("prepared native snapshots reject source and header changes while allowing generated build outputs", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "native-input-snapshot-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const folder of ["src", "node_modules/header", "build/Release", "Release"]) mkdirSync(path.join(directory, folder), { recursive: true });
  writeFileSync(path.join(directory, "src/lib.cc"), "original source");
  writeFileSync(path.join(directory, "node_modules/header/napi.h"), "original header");
  writeFileSync(path.join(directory, "Release/node.lib"), "original import library");
  const expected = treeSnapshot(directory);
  writeFileSync(path.join(directory, "build/Release/addon.node"), "generated binary");
  assert.doesNotThrow(() => verifyTreeSnapshot(directory, expected));
  writeFileSync(path.join(directory, "src/lib.cc"), "changed source");
  assert.throws(() => verifyTreeSnapshot(directory, expected), /source changed/i);
  writeFileSync(path.join(directory, "src/lib.cc"), "original source");
  writeFileSync(path.join(directory, "node_modules/header/napi.h"), "changed header");
  assert.throws(() => verifyTreeSnapshot(directory, expected), /source changed/i);
  writeFileSync(path.join(directory, "node_modules/header/napi.h"), "original header");
  writeFileSync(path.join(directory, "Release/node.lib"), "changed import library");
  assert.throws(() => verifyTreeSnapshot(directory, expected), /source changed/i);
});

test("WinPTY compilation cleans its generated version header and rechecks the original sources", (t) => {
  const source = mkdtempSync(path.join(tmpdir(), "native-winpty-build-"));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  const generated = path.join(source, "deps/winpty/src/gen");
  const header = path.join(generated, "GenVersion.h"), input = path.join(source, "binding.gyp");
  writeFileSync(input, "original build manifest");
  const expected = treeSnapshot(source);
  const emitHeader = () => {
    mkdirSync(generated, { recursive: true });
    writeFileSync(header, "generated WinPTY version information");
  };

  buildWithWinptyVersionHeader(source, expected, emitHeader);
  assert.equal(existsSync(header), false);
  assert.throws(() => buildWithWinptyVersionHeader(source, expected, () => {
    emitHeader();
    throw new Error("compiler failure");
  }), /compiler failure/);
  assert.equal(existsSync(header), false);
  assert.throws(() => buildWithWinptyVersionHeader(source, expected, () => {
    emitHeader();
    writeFileSync(input, "changed build manifest");
  }), /source changed/i);
  assert.equal(existsSync(header), false);
});

test("native extraction omits one packaging entry and still snapshots the remaining source", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "native-archive-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = path.join(directory, "ripgrep-pinned");
  mkdirSync(path.join(source, "pkg", "brew"), { recursive: true });
  writeFileSync(path.join(source, "HomebrewFormula"), "packaging alias");
  writeFileSync(path.join(source, "pkg", "brew", "HomebrewFormula"), "packaging source");
  writeFileSync(path.join(source, "Cargo.toml"), "build manifest");
  const archive = path.join(directory, "ripgrep.tar");
  execFileSync("tar", ["-cf", archive, "-C", directory, "ripgrep-pinned"]);

  const prepared = path.join(directory, "prepared");
  extractNativeArchive(archive, prepared, "ripgrep-pinned/HomebrewFormula");
  assert.equal(existsSync(path.join(prepared, "HomebrewFormula")), false);
  assert.equal(readFileSync(path.join(prepared, "pkg", "brew", "HomebrewFormula"), "utf8"), "packaging source");
  const expected = treeSnapshot(prepared);
  writeFileSync(path.join(prepared, "Cargo.toml"), "altered build manifest");
  assert.throws(() => verifyTreeSnapshot(prepared, expected), /source changed/i);
});
