import { afterEach, expect, it } from "vitest";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, linkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ActionAuditLog } from "../../src/audit.ts";
import { verifyWindowsPrivatePath } from "../../src/windows-privacy.ts";
import { grantWindowsReadToEveryone, revokeWindowsReadFromEveryone } from "../support/windows-acl.ts";

const roots: string[] = []; afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() { const root = realpathSync.native(mkdtempSync(join(tmpdir(), "action-audit-"))); roots.push(root); return { root, directory: join(root, "audit") }; }
const workspace = "a".repeat(32), input = { kind: "tool.state", phase: "observed", status: "running", action: "read" } as const;

it("appends canonical linked metadata and retains sequence/head across process-local restart", () => {
  const f = fixture(), log = new ActionAuditLog({ directory: f.directory });
  const first = log.append(workspace, input), second = log.append(workspace, { ...input, status: "completed" });
  expect(first).toMatchObject({ seq: 1, prev: "0".repeat(64), workspace, kind: "tool.state" }); expect(second).toMatchObject({ seq: 2, prev: first.hash });
  expect(log.verify()).toMatchObject({ state: "healthy", entries: 2, published: 2, complete: true, head: second.hash });
  const reopened = new ActionAuditLog({ directory: f.directory }); const third = reopened.append(workspace, input); expect(third.seq).toBe(3); expect(third.prev).toBe(second.hash);
  if (process.platform === "win32") { expect(() => verifyWindowsPrivatePath(log.path, false)).not.toThrow(); expect(() => verifyWindowsPrivatePath(f.directory, true)).not.toThrow(); }
  else { expect(statSync(log.path).mode & 0o777).toBe(0o600); expect(statSync(f.directory).mode & 0o777).toBe(0o700); }
  expect(() => log.append(workspace, { ...input, args: "secret-canary" } as never)).toThrow(); expect(readFileSync(log.path, "utf8")).not.toContain("secret-canary");
});

it.each(["change", "delete", "reorder", "truncate", "foreign-tail"])("detects %s and never overwrites the damaged evidence", mode => {
  const f = fixture(), log = new ActionAuditLog({ directory: f.directory }); log.append(workspace, input); log.append(workspace, input);
  const lines = readFileSync(log.path, "utf8").trimEnd().split("\n");
  const broken = mode === "change" ? lines.join("\n").replace('"action":"read"', '"action":"edit"') + "\n" : mode === "delete" ? lines[1]! + "\n" : mode === "reorder" ? lines.reverse().join("\n") + "\n" : mode === "truncate" ? lines[0]! + "\n" : lines.join("\n") + "\nforeign\n";
  writeFileSync(log.path, broken); expect(log.verify()).toMatchObject({ state: "invalid", complete: false });
  expect(() => log.append(workspace, input)).toThrow(); expect(readFileSync(log.path, "utf8")).toBe(broken);
});

it("rejects unsafe permissions and hard links without touching their contents", () => {
  const f = fixture(), log = new ActionAuditLog({ directory: f.directory }); log.append(workspace, input);
  if (process.platform === "win32") grantWindowsReadToEveryone(log.path); else chmodSync(log.path, 0o644);
  expect(log.verify()).toMatchObject({ state: "unavailable", complete: false }); expect(() => log.append(workspace, input)).toThrow();
  if (process.platform === "win32") revokeWindowsReadFromEveryone(log.path); else chmodSync(log.path, 0o600);
  linkSync(log.path, join(f.root, "other")); expect(() => log.append(workspace, input)).toThrow(); expect(log.verify().complete).toBe(false);
});

it("filters pages to the owning workspace and validates cursors and inspection limits", () => {
  const f = fixture(), log = new ActionAuditLog({ directory: f.directory }); log.append(workspace, input); log.append("b".repeat(32), input); log.append(workspace, input);
  const first = log.page(workspace, { limit: 1 }); expect(first.entries.map(e => e.seq)).toEqual([3]); expect(first.next).toBe(3);
  expect(log.page(workspace, { limit: 1, before: first.next! }).entries.map(e => e.seq)).toEqual([1]);
  expect(() => log.page(workspace, { limit: 101 })).toThrow(); expect(log.verify({ maxBytes: 1 })).toMatchObject({ state: "limited", complete: false });
});

it("inspects absent state without creating it and refuses a missing recorded tail", () => {
  const f = fixture(), log = new ActionAuditLog({ directory: f.directory, readonly: true }); expect(log.verify()).toMatchObject({ state: "absent", complete: false }); expect(() => statSync(f.directory)).toThrow();
  const writer = new ActionAuditLog({ directory: f.directory }); writer.append(workspace, input); writeFileSync(writer.path, ""); expect(log.verify().state).toBe("invalid");
});
