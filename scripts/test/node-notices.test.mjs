import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as nodeBundle from "../../build/scripts/fetch-node.mjs";

test("the Node license is extracted from every supported official archive layout", () => {
  for (const target of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win-arm64", "win-x64"]) {
    assert.equal(nodeBundle.licensePathFor("24.21.0", target), `node-v24.21.0-${target}/LICENSE`);
  }
});

test("cached Node bundles require the matching full license and executable bytes", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "node-notices-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const hash = (text) => createHash("sha256").update(text).digest("hex");
  const license = "Synthetic Node and bundled component license terms\n";
  writeFileSync(path.join(directory, "node"), "binary");
  writeFileSync(path.join(directory, "LICENSE"), license);
  writeFileSync(path.join(directory, "SOURCE.json"), JSON.stringify({ version: "24.21.0", binarySha256: hash("binary"), licenseSha256: hash(license) }));
  assert.equal(nodeBundle.nodeBundleReady(directory, "24.21.0", "node"), true);
  assert.equal(nodeBundle.nodeBundleReady(directory, "24.22.0", "node"), false);
  writeFileSync(path.join(directory, "LICENSE"), "Changed");
  assert.equal(nodeBundle.nodeBundleReady(directory, "24.21.0", "node"), false);
  rmSync(path.join(directory, "LICENSE"));
  assert.equal(nodeBundle.nodeBundleReady(directory, "24.21.0", "node"), false);
});
