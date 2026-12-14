import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertKeyringBindingLoads } from "../../build/scripts/native-record.mjs";

test("keyring load preflight never constructs an entry or inherits credential variables", t => {
  const previous = process.env.MERMAIDE_PREFLIGHT_SECRET;
  process.env.MERMAIDE_PREFLIGHT_SECRET = "synthetic-test-only";
  t.after(() => { if (previous === undefined) delete process.env.MERMAIDE_PREFLIGHT_SECRET; else process.env.MERMAIDE_PREFLIGHT_SECRET = previous; });
  const directory = mkdtempSync(join(tmpdir(), "keyring-load-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "binding.cjs");
  writeFileSync(file, 'if (Object.keys(process.env).some(name => /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/.test(name))) throw Error("Credential environment inherited"); module.exports.AsyncEntry = class { constructor() { throw Error("Entry construction forbidden"); } };');
  assert.doesNotThrow(() => assertKeyringBindingLoads(file));
});
test("keyring load preflight rejects unloadable bindings and missing ABI exports", t => {
  const directory = mkdtempSync(join(tmpdir(), "keyring-load-failure-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "binding.cjs");
  for (const source of ['throw Error("Synthetic dlopen failure")', 'module.exports = {}']) {
    writeFileSync(file, source);
    assert.throws(() => assertKeyringBindingLoads(file), /keyring.*load/i);
  }
});
