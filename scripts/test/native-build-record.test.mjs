import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("native build records bind every source, license document, and produced binary", async (t) => {
  const { writeNativeBuildRecord, readNativeBuildRecord } = await import("../../build/scripts/native-record.mjs");
  const directory = mkdtempSync(path.join(tmpdir(), "native-build-record-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(path.join(directory, "bin"));
  writeFileSync(path.join(directory, "bin", "addon.node"), "built native bytes");
  const entries = [{ identity: "source@1", license: "MIT", documents: [{ name: "LICENSE", text: "Original source license\n" }] }];
  const sha256 = createHash("sha256").update("built native bytes").digest("hex");
  const inputSha256 = "a".repeat(64);
  writeNativeBuildRecord({ directory, target: "darwin-arm64", inputSha256, entries, binaries: [{ file: "bin/addon.node", destination: "node_modules/addon/addon.node", components: ["source@1"] }] });
  const built = readNativeBuildRecord({ directory, target: "darwin-arm64", inputSha256 });
  assert.equal(built.binaries[0].sha256, sha256);
  assert.equal(built.entries[0].documents[0].text, entries[0].documents[0].text);
  assert.throws(() => readNativeBuildRecord({ directory, target: "darwin-x64", inputSha256 }), /target/i);
  assert.throws(() => readNativeBuildRecord({ directory, target: "darwin-arm64", inputSha256: "b".repeat(64) }), /input|stale/i);
  writeFileSync(path.join(directory, "bin", "addon.node"), "changed native bytes");
  assert.throws(() => readNativeBuildRecord({ directory, target: "darwin-arm64", inputSha256 }), /hash|changed|stale/i);
});

test("native build records reject uncovered components, escaping outputs, and changed notice text", async (t) => {
  const { writeNativeBuildRecord, readNativeBuildRecord } = await import("../../build/scripts/native-record.mjs");
  const directory = mkdtempSync(path.join(tmpdir(), "native-build-record-invalid-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(path.join(directory, "addon.node"), "built bytes");
  const inputSha256 = "a".repeat(64), target = "darwin-arm64";
  const entries = [{ identity: "wrapper@1", license: "MIT", documents: [{ name: "LICENSE", text: "Wrapper license\n" }] }];
  const base = { directory, inputSha256, target, entries };
  assert.throws(() => writeNativeBuildRecord({ ...base, binaries: [{ file: "addon.node", destination: "node_modules/addon/addon.node", components: ["missing@1"] }] }), /component|license/i);
  assert.throws(() => writeNativeBuildRecord({ ...base, binaries: [{ file: "../outside.node", destination: "node_modules/addon/addon.node", components: ["wrapper@1"] }] }), /escape|path/i);
  writeNativeBuildRecord({ ...base, binaries: [{ file: "addon.node", destination: "node_modules/addon/addon.node", components: ["wrapper@1"] }] });
  const file = path.join(directory, "build-record.json");
  const record = JSON.parse(readFileSync(file, "utf8")); record.entries[0].documents[0].text = "Changed text";
  writeFileSync(file, JSON.stringify(record));
  assert.throws(() => readNativeBuildRecord({ directory, target, inputSha256 }), /license|document|hash/i);
});

test("native output architecture checks reject a binary built for the other target", async (t) => {
  const { assertNativeArchitecture } = await import("../../build/scripts/native-record.mjs");
  const directory = mkdtempSync(path.join(tmpdir(), "native-architecture-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "addon.node"), header = Buffer.alloc(64);
  header.writeUInt32LE(0xfeedfacf, 0); header.writeUInt32LE(0x0100000c, 4);
  writeFileSync(file, header);
  assert.doesNotThrow(() => assertNativeArchitecture(file, "arm64"));
  assert.throws(() => assertNativeArchitecture(file, "x64"), /architecture|target/i);
});
