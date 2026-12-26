import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { reviewedFixtureMode, setReviewedFixtureMode } from "../../storage/test/support/reviewed-mode.ts";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import * as config from "../src/index.ts";
import { grantWindowsReadToEveryone, revokeWindowsReadFromEveryone } from "../../storage/test/support/windows-acl.ts";
import { verifyWindowsPrivatePath } from "../../storage/src/windows-privacy.ts";

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true })));
function fixture(write?: (file: string, content: Buffer) => void) {
  const directory = realpathSync.native(mkdtempSync(path.join(tmpdir(), "pearl-install-"))); directories.push(directory);
  const workspace = path.join(directory, "workspace"), home = path.join(directory, "home"), mermaideRoot = path.join(workspace, ".mermaide"), targetRoot = path.join(mermaideRoot, "pearls/kit"); mkdirSync(workspace); mkdirSync(home);
  const gate = new config.SafetyGate({ workspace, home, userConfigDir: path.join(home, ".mermaide"), dataDir: path.join(directory, "private"), workspaceTrusted: true });
  const transactions = new config.ReviewedConfigTransactions({ gate, mermaideRoot, ...(write ? { write } : {}) });
  const request = { operation: "install" as const, id: "pearl:kit", kind: "pearl" as const, scope: "workspace" as const, targetRoot, source: { kind: "folder" as const, location: path.join(workspace, "source"), ref: null, revision: null, sha256: "a".repeat(64) }, activation: { mode: "manual" as const, patterns: [], reason: "Explicit install" }, sourceIdentity: "source-r1" };
  const apply = (plan: config.ReviewedConfigPlan) => transactions.apply({ planId: plan.planId, approvalHash: plan.approvalHash, currentSourceIdentity: plan.sourceIdentity, reviewed: true });
  return { workspace, targetRoot, mermaideRoot, gate, transactions, request, apply };
}

it.each(["__proto__", "constructor"])("binds the %s resource to preview, deletion, restore and later admission", async file => {
  const h = fixture(), files = Object.fromEntries([["PEARL.md", native], [file, script]]);
  const plan = await h.transactions.prepare({ ...h.request, files });
  expect(Object.hasOwn(plan.after.files, file)).toBe(true);
  expect(Object.hasOwn(plan.scan.hashes, file)).toBe(true);
  const installed = await h.apply(plan);
  const item: config.ConfigItem = { kind: "pearl", id: "pearl:kit", scope: "workspace", source: { connector: "mermaide", path: path.join(h.targetRoot, "PEARL.md") }, data: {} };
  expect(h.gate.isApproved(item)).toBe(true); expect(h.gate.approvedFile(item, file)?.toString("utf8")).toBe(script);
  const update = await h.transactions.prepare({ ...h.request, operation: "update", sourceIdentity: "remove-resource", files: { "PEARL.md": native } });
  await h.apply(update); expect(existsSync(path.join(h.targetRoot, file))).toBe(false);
  const restore = await h.transactions.prepareRestore({ id: h.request.id, versionId: installed.installation!.versionId }); await h.apply(restore);
  expect(h.gate.approvedFile(item, file)?.toString("utf8")).toBe(script);
  writeFileSync(path.join(h.targetRoot, file), "Changed resource."); expect(h.gate.isApproved(item)).toBe(false);
});
const native = "---\nname: kit\ndescription: Test helpers\nkeywords: [test]\n---\nUse owned helpers.";
const script = "process.stdin.resume();\n";

it.runIf(process.platform === "win32")("grants Windows execute access only to the reviewed script and only for its owner", async () => {
  const h = fixture();
  const plan = await h.transactions.prepare({ ...h.request, files: { "PEARL.md": native, "server.mjs": script }, modes: { "PEARL.md": 0o600, "server.mjs": 0o700 } });
  await h.apply(plan);
  // Inspect the OS grants independently of the native binding's mode decoder.
  const inspect = `
    $ErrorActionPreference = 'Stop'
    $sid = [System.Security.Principal.SecurityIdentifier]
    $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    foreach ($file in 'PEARL.md','server.mjs') {
      $acl = [System.IO.File]::GetAccessControl([System.IO.Path]::Combine($PWD.Path, $file))
      $rules = $acl.GetAccessRules($true, $true, $sid)
      if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($sid).Value -ne $user.Value -or $rules.Count -ne 1 -or
          $rules[0].IdentityReference.Value -ne $user.Value -or $rules[0].AccessControlType -ne 'Allow' -or $rules[0].IsInherited) { throw 'Unexpected reviewed ACL' }
      [bool]($rules[0].FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::ExecuteFile)
    }`;
  const shell = path.join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const actual = execFileSync(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(inspect, "utf16le").toString("base64")], { cwd: h.targetRoot, encoding: "utf8", windowsHide: true, timeout: 2000 });
  expect(actual.trim().split(/\r?\n/)).toEqual(["False", "True"]);
});

it.runIf(process.platform === "win32")("withdraws Windows Pearl approval and refuses stale apply when only the protected ACL changes", async () => {
  const h = fixture(), file = path.join(h.targetRoot, "PEARL.md");
  const plan = await h.transactions.prepare({ ...h.request, files: { "PEARL.md": native } });
  expect(plan.after.files["PEARL.md"]?.mode).toBe(0o600);
  await h.apply(plan);
  const item: config.ConfigItem = { kind: "pearl", id: "pearl:kit", scope: "workspace", source: { connector: "mermaide", path: file }, data: {} };
  verifyWindowsPrivatePath(file, false);
  expect(h.gate.isApproved(item)).toBe(true);
  const update = await h.transactions.prepare({ ...h.request, operation: "update", files: { "PEARL.md": native + "\nUpdated." } });
  grantWindowsReadToEveryone(file);
  try {
    expect(() => verifyWindowsPrivatePath(file, false)).toThrow(/ACL/);
    expect(h.gate.isApproved(item)).toBe(false);
    await expect(h.apply(update)).rejects.toThrow(/changed after review/);
    expect(readFileSync(file, "utf8")).toBe(native);
  } finally { revokeWindowsReadFromEveryone(file); }
  expect(h.gate.isApproved(item)).toBe(true);
});

it("admits an existing multi-file skill regardless of filesystem enumeration order", async () => {
  const h = fixture(), targetRoot = path.join(h.mermaideRoot, "skills/review");
  const plan = await h.transactions.prepare({ ...h.request, id: "skill:review", kind: "skill", targetRoot, files: { "SKILL.md": "---\nname: review\ndescription: Review work.\n---\nRead references.", "references/guide.md": "Owned reference." } });
  await expect(h.apply(plan)).resolves.toMatchObject({ applied: true });
  const item: config.ConfigItem = { kind: "skill", id: "skill:review", scope: "workspace", source: { connector: "mermaide", path: path.join(targetRoot, "SKILL.md") }, data: {} };
  expect(h.gate.isApproved(item)).toBe(true);
  writeFileSync(path.join(targetRoot, "references/guide.md"), "Changed reference."); expect(h.gate.isApproved(item)).toBe(false);
});

it("reviews safe executable intent before writing and restores the approved file modes", async () => {
  const h = fixture();
  const plan = await h.transactions.prepare({ ...h.request, files: { "PEARL.md": native, "bin/server.mjs": script }, modes: { "PEARL.md": 0o600, "bin/server.mjs": 0o700 } });
  expect(existsSync(h.targetRoot)).toBe(false);
  expect(plan.after.files["bin/server.mjs"]?.mode).toBe(0o700);
  expect(plan.changes.find(change => change.path === "bin/server.mjs")).toMatchObject({ beforeMode: null, afterMode: 0o700 });
  const installed = await h.apply(plan); expect(installed.installation).not.toBeNull();
  expect(reviewedFixtureMode(path.join(h.targetRoot, "bin/server.mjs"))).toBe(0o700);
  const versionId = installed.installation!.versionId;
  setReviewedFixtureMode(path.join(h.targetRoot, "bin/server.mjs"), 0o600);
  const restore = await h.transactions.prepareRestore({ id: h.request.id, versionId });
  expect(restore.changes.find(change => change.path === "bin/server.mjs")).toMatchObject({ beforeMode: 0o600, afterMode: 0o700 });
  await h.apply(restore); expect(readFileSync(path.join(h.targetRoot, "bin/server.mjs"), "utf8")).toBe(script); expect(reviewedFixtureMode(path.join(h.targetRoot, "bin/server.mjs"))).toBe(0o700);
});

it("installs and admits an original nested Claude manifest and cached resources without adding PEARL.md", async () => {
  const h = fixture(), manifest = JSON.stringify({ name: "kit", description: "Original plugin" });
  const plan = await h.transactions.prepare({ ...h.request, entryFile: ".claude-plugin/plugin.json", files: { ".claude-plugin/plugin.json": manifest, "scripts/check.mjs": script }, modes: { "scripts/check.mjs": 0o600 } });
  await h.apply(plan);
  expect(existsSync(path.join(h.targetRoot, "PEARL.md"))).toBe(false); expect(readFileSync(path.join(h.targetRoot, ".claude-plugin/plugin.json"), "utf8")).toBe(manifest);
  const item: config.ConfigItem = { kind: "pearl", id: "pearl:kit", scope: "workspace", source: { connector: "mermaide", path: path.join(h.targetRoot, ".claude-plugin/plugin.json") }, data: {} };
  expect(h.gate.isApproved(item)).toBe(true); expect(h.gate.approvedText(item)).toBe(manifest);
  const alias = path.join(h.workspace, "bundle-alias"); symlinkSync(h.targetRoot, alias, "junction");
  const aliased = { ...item, source: { ...item.source, path: path.join(alias, ".claude-plugin/plugin.json") } };
  expect(h.gate.isApproved(aliased)).toBe(true); expect(h.gate.approvedText(aliased)).toBe(manifest);
  expect(h.gate.approvedFile(item, "scripts/check.mjs")?.toString("utf8")).toBe(script); expect(h.gate.approvedFile(item, "../outside")).toBeUndefined();
  const snapshot = h.gate.approvedSnapshot(item); expect(snapshot?.root).toBe(h.targetRoot);
  if (!snapshot) throw new Error("Missing admitted snapshot");
  (snapshot.files as Record<string, unknown>)["scripts/check.mjs"] = { sha256: "f".repeat(64), mode: 0o700 };
  expect(h.gate.isApproved(item)).toBe(true);
  writeFileSync(path.join(h.targetRoot, "scripts/check.mjs"), "Changed script."); expect(h.gate.approvedFile(item, "scripts/check.mjs")).toBeUndefined();
});

it("refuses unsafe requested modes and source or target changes without altering the installation", async () => {
  const h = fixture();
  await expect(h.transactions.prepare({ ...h.request, files: { "PEARL.md": native }, modes: { "PEARL.md": 0o4777 } })).rejects.toThrow(/mode|permission/i);
  await expect(h.transactions.prepare({ ...h.request, entryFile: "../outside", files: { "PEARL.md": native } })).rejects.toThrow(/manifest|entry|path/i);
  const plan = await h.transactions.prepare({ ...h.request, files: { "PEARL.md": native }, modes: { "PEARL.md": 0o600 } });
  await expect(h.transactions.apply({ planId: plan.planId, approvalHash: plan.approvalHash, currentSourceIdentity: "changed-source", reviewed: true })).rejects.toThrow(/source changed/i);
  expect(existsSync(h.targetRoot)).toBe(false);
});

it("retains the old tree and executable modes when a later update write fails", async () => {
  const h = fixture(), initial = await h.transactions.prepare({ ...h.request, files: { "PEARL.md": native, "bin/server.mjs": script }, modes: { "PEARL.md": 0o600, "bin/server.mjs": 0o700 } });
  await h.apply(initial);
  let fail = true;
  const broken = new config.ReviewedConfigTransactions({ gate: h.gate, mermaideRoot: h.mermaideRoot, write: (file, content) => { if (fail && file.endsWith("server.mjs")) { fail = false; throw new Error("Injected update failure"); } mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, content); } });
  const update = await broken.prepare({ ...h.request, operation: "update", sourceIdentity: "source-r2", files: { "PEARL.md": native + "\nUpdated.", "bin/server.mjs": "process.exit(0);\n" }, modes: { "PEARL.md": 0o600, "bin/server.mjs": 0o600 } });
  await expect(broken.apply({ planId: update.planId, approvalHash: update.approvalHash, currentSourceIdentity: update.sourceIdentity, reviewed: true })).rejects.toThrow(/Injected update failure/);
  expect(readFileSync(path.join(h.targetRoot, "PEARL.md"), "utf8")).toBe(native); expect(readFileSync(path.join(h.targetRoot, "bin/server.mjs"), "utf8")).toBe(script); expect(reviewedFixtureMode(path.join(h.targetRoot, "bin/server.mjs"))).toBe(0o700);
});

it("keeps a conflicting edit quarantined if it races reviewed Pearl rollback", async () => {
  const h = fixture(), main = path.join(h.targetRoot, "PEARL.md");
  const initial = await h.transactions.prepare({ ...h.request, files: { "PEARL.md": native, "server.mjs": script } });
  await h.apply(initial);
  const lock = readFileSync(path.join(h.mermaideRoot, "lock.json"));
  const broken = new config.ReviewedConfigTransactions({ gate: h.gate, mermaideRoot: h.mermaideRoot, write: (file, content) => {
    if (file.endsWith("server.mjs")) { writeFileSync(main, "Concurrent manual edit"); throw new Error("Late failure"); }
    writeFileSync(file, content);
  } });
  const update = await broken.prepare({ ...h.request, operation: "update", sourceIdentity: "source-r2", files: { "PEARL.md": native + "\nUpdated.", "server.mjs": "process.exit(0);" } });
  await expect(broken.apply({ planId: update.planId, approvalHash: update.approvalHash, currentSourceIdentity: update.sourceIdentity, reviewed: true })).rejects.toThrow(/rollback requires review/);
  expect(h.gate.canMutate()).toBe(false);
  expect(() => config.recoverReviewedConfigTransaction(h.gate)).toThrow(/external configuration edits/i);
  expect(readFileSync(main, "utf8")).toBe("Concurrent manual edit");
  expect(readFileSync(path.join(h.mermaideRoot, "lock.json"))).toEqual(lock);
});

it.runIf(process.platform === "win32")("rolls back a Windows ACL-only adoption before clearing the pending checkpoint", async () => {
  const h = fixture(() => { throw new Error("Failed second write"); });
  mkdirSync(h.targetRoot, { recursive: true });
  const main = path.join(h.targetRoot, "PEARL.md");
  writeFileSync(main, native);
  const before = h.gate.freeze(h.targetRoot);
  const plan = await h.transactions.prepare({ ...h.request, replaceManual: true, files: { "PEARL.md": native, "server.mjs": script }, modes: { "PEARL.md": 0o600, "server.mjs": 0o700 } });
  expect(plan.changes.find(change => change.path === "PEARL.md")).toMatchObject({ beforeMode: 0o666, afterMode: 0o600 });
  await expect(h.apply(plan)).rejects.toThrow(/Failed second write/);
  expect(h.gate.freeze(h.targetRoot)).toEqual(before);
  expect(readFileSync(main, "utf8")).toBe(native);
  expect(h.gate.canMutate()).toBe(true);
  expect(existsSync(path.join(h.gate.dataDir, "pending-transaction.json"))).toBe(false);
});
