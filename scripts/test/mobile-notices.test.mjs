import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { metroInputs, nativeNoticeEntries } from "../../apps/companion/scripts/notices.mjs";

test("mobile native notices include original non-wrapper licenses and reject changed upstream bytes", () => {
  const entries = nativeNoticeEntries();
  assert.equal(entries.find(entry => entry.identity === "boost@1.84.0").license, "BSL-1.0");
  assert.match(entries.find(entry => entry.identity.startsWith("ZXingObjC@")).documents.find(document => document.name.endsWith("/NOTICE")).text, /NOTICES FOR BARCODE4J/);
  assert.match(entries.find(entry => entry.identity.startsWith("Hermes@")).documents.find(document => document.name.endsWith("llvh/LICENSE.txt")).text, /LLVM Exceptions/);
  const root = mkdtempSync(join(tmpdir(), "mobile-license-integrity-"));
  try {
    const sources = JSON.parse(readFileSync("core/licenses/mobile/sources.json", "utf8")), document = sources.entries[0].documents[0];
    mkdirSync(join(root, "core/licenses/mobile"), { recursive: true });
    writeFileSync(join(root, "core/licenses/mobile/sources.json"), JSON.stringify({ entries: [sources.entries[0]] }));
    writeFileSync(join(root, document.file), "Altered license");
    assert.throws(() => nativeNoticeEntries(root), /hash mismatch/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("Metro license paths reject traversal and ignore only virtual sources", () => {
  assert.deepEqual(metroInputs({ sources: ["/node_modules/react/index.js", "\0polyfill:external-require"] }), ["node_modules/react/index.js"]);
  assert.throws(() => metroInputs({ sources: ["../outside.js"] }), /Invalid Metro source path/);
});
