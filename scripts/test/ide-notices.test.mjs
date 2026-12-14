import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeNoticeArtifact } from "../../build/scripts/notice-artifacts.mjs";

test("IDE aggregation preserves upstream notices, is repeatable, and rejects incomplete components", async (t) => {
  const { assembleIdeNotices, verifyIdeNotices } = await import("../../build/scripts/ide-notices.mjs");
  const directory = mkdtempSync(path.join(tmpdir(), "ide-notices-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const appRoot = path.join(directory, "app");
  const electronLicense = path.join(directory, "LICENSES.chromium.html");
  mkdirSync(appRoot);
  writeFileSync(path.join(appRoot, "ThirdPartyNotices.txt"), "Original Code-OSS notice\n");
  writeFileSync(electronLicense, "<html>Original Electron license terms</html>\n");
  for (const component of ["core", "extensions/mermaide/dist"]) {
    const destination = path.join(appRoot, component); mkdirSync(destination, { recursive: true });
    writeFileSync(path.join(destination, "bundle.js"), "synthetic payload\n");
    writeNoticeArtifact({ directory: destination, entries: [{ identity: component, license: "MIT", documents: [{ name: "LICENSE", text: "Original component license\n" }] }] });
  }
  assembleIdeNotices({ appRoot, electronLicense });
  const first = readFileSync(path.join(appRoot, "ThirdPartyNotices.txt"), "utf8");
  assert.ok(first.includes("Original Code-OSS notice\n"));
  assert.ok(first.includes("Original Electron license terms"));
  assert.ok(first.includes("extensions/mermaide/dist"));
  assert.ok(first.includes("core"));
  assert.equal(verifyIdeNotices({ appRoot, electronLicense }), true);
  assembleIdeNotices({ appRoot, electronLicense });
  assert.equal(readFileSync(path.join(appRoot, "ThirdPartyNotices.txt"), "utf8"), first);
  writeFileSync(electronLicense, "Changed Electron text");
  assert.throws(() => verifyIdeNotices({ appRoot, electronLicense }), /changed|mismatch|stale/i);
  writeFileSync(electronLicense, "<html>Original Electron license terms</html>\n");
  rmSync(path.join(appRoot, "core", "ThirdPartyNotices.json"));
  assert.throws(() => assembleIdeNotices({ appRoot, electronLicense }), /ENOENT|missing/i);
  assert.equal(readFileSync(path.join(appRoot, "ThirdPartyNotices.txt"), "utf8"), first);
});

test("IDE aggregation includes the first-party remote UI and rejects a modified resolver bundle", async (t) => {
  const { assembleIdeNotices, verifyIdeNotices } = await import("../../build/scripts/ide-notices.mjs");
  const appRoot = mkdtempSync(path.join(tmpdir(), "remote-ide-notices-")), electronLicense = path.join(appRoot, "electron.html");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  writeFileSync(path.join(appRoot, "ThirdPartyNotices.txt"), "Original Code-OSS notice\n");
  writeFileSync(electronLicense, "Original Electron license\n");
  for (const component of ["core", "extensions/mermaide/dist", "extensions/mermaide-remote/dist"]) {
    const destination = path.join(appRoot, component); mkdirSync(destination, { recursive: true });
    writeFileSync(path.join(destination, "extension.js"), "original bundle");
    writeNoticeArtifact({ directory: destination, entries: [{ identity: component, license: "Apache-2.0", documents: [{ name: "LICENSE", text: "Original component terms" }] }] });
  }
  assembleIdeNotices({ appRoot, electronLicense });
  assert.equal(verifyIdeNotices({ appRoot, electronLicense }), true);
  assert.ok(readFileSync(path.join(appRoot, "ThirdPartyNotices.txt"), "utf8").includes("extensions/mermaide-remote/dist"));
  writeFileSync(path.join(appRoot, "extensions/mermaide-remote/dist/extension.js"), "modified resolver");
  assert.throws(() => verifyIdeNotices({ appRoot, electronLicense }), /mismatch|stale|changed/i);
});
