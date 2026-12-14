import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { collectBundledNoticeEntries } from "../../core/bundled-notices.mjs";

test("legacy npm license objects retain their declared license with the original text", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "legacy-license-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "node_modules", "legacy"); mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: "legacy", version: "1.0.0", license: { type: "MIT", url: "https://example.com/license" } }));
  writeFileSync(path.join(directory, "LICENSE"), "Original MIT text\n");
  const entries = collectBundledNoticeEntries({ root, inputs: ["node_modules/legacy/index.js"] });
  assert.equal(entries[0].license, "MIT");
  assert.equal(entries[0].documents[0].text, "Original MIT text\n");
});
