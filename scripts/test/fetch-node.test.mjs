import assert from "node:assert/strict";
import { test } from "node:test";
import { artifactFor, expectedSha256 } from "../../build/scripts/fetch-node.mjs";

test("archive names and executable paths match nodejs.org's layout", () => {
  assert.deepEqual(artifactFor("24.21.0", "darwin-arm64"), { archive: "node-v24.21.0-darwin-arm64.tar.gz", executable: "node-v24.21.0-darwin-arm64/bin/node", format: "tar.gz" });
  assert.deepEqual(artifactFor("24.21.0", "linux-x64"), { archive: "node-v24.21.0-linux-x64.tar.xz", executable: "node-v24.21.0-linux-x64/bin/node", format: "tar.xz" });
  assert.deepEqual(artifactFor("24.21.0", "win-arm64"), { archive: "node-v24.21.0-win-arm64.zip", executable: "node-v24.21.0-win-arm64/node.exe", format: "zip" });
  assert.throws(() => artifactFor("24.21.0", "sunos-x64"), /Unknown target/);
});

test("checksums are read for the exact file name only", () => {
  const sums = `${"a".repeat(64)}  node-v24.21.0-darwin-arm64.tar.gz\n${"b".repeat(64)}  node-v24.21.0-darwin-arm64.tar.xz\n`;
  assert.equal(expectedSha256(sums, "node-v24.21.0-darwin-arm64.tar.gz"), "a".repeat(64));
  assert.equal(expectedSha256(sums, "node-v24.21.0-darwin-x64.tar.gz"), undefined);
});
