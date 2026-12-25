import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { MemorySessions, SessionBinding } from "@mermaide/acp";
import { acpSessions } from "../src/acp.ts";
import { verifyWindowsPrivatePath } from "../../storage/src/windows-privacy.ts";
import { grantWindowsReadToEveryone, revokeWindowsReadFromEveryone } from "../../storage/test/support/windows-acl.ts";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() { const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "acp-binding-"))); roots.push(dir); return dir; }

it("persists only validated workspace-scoped identities and modes with private file permissions", () => {
  const dir = fixture(), hash = "a".repeat(32), id = "ses_" + "a".repeat(26);
  const first = new MemorySessions(acpSessions(dir, hash));
  const binding = SessionBinding.parse({ id, coreId: "ses_" + "b".repeat(26), cwd: dir, mode: "plan", boundMode: "plan" });
  first.set(binding); binding.mode = "vibe";
  expect(new MemorySessions(acpSessions(dir, hash)).get(id)).toMatchObject({ id, mode: "plan", boundMode: "plan" });
  const file = join(dir, "acp", hash, id + ".json");
  if (process.platform === "win32") expect(() => verifyWindowsPrivatePath(file, false)).not.toThrow();
  else expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(() => acpSessions(dir, "../outside")).toThrow();
  expect(() => first.get("../../escape")).toThrow();
});

it("refuses readable bindings and symlinked workspace stores", () => {
  const dir = fixture(), hash = "b".repeat(32), id = "ses_" + "c".repeat(26);
  const store = acpSessions(dir, hash);
  store.write(SessionBinding.parse({ id, coreId: id, cwd: dir, mode: "vibe", boundMode: "vibe" }));
  const file = join(dir, "acp", hash, id + ".json");
  if (process.platform === "win32") {
    grantWindowsReadToEveryone(file);
    try {
      const original = readFileSync(file);
      expect(() => store.read(id)).toThrow(/private|ACL/);
      expect(() => store.write(SessionBinding.parse({ id, coreId: id, cwd: dir, mode: "plan", boundMode: "plan" }))).toThrow(/private|ACL/);
      expect(readFileSync(file)).toEqual(original);
    } finally { revokeWindowsReadFromEveryone(file); }
    symlinkSync(join(dir, "acp", hash), join(dir, "acp", "c".repeat(32)), "junction");
    expect(() => acpSessions(dir, "c".repeat(32))).toThrow(/unlinked|ACL/);
  } else {
    chmodSync(file, 0o644); expect(() => store.read(id)).toThrow(/Unsafe/);
    symlinkSync(join(dir, "acp", hash), join(dir, "acp", "c".repeat(32)));
    expect(() => acpSessions(dir, "c".repeat(32))).toThrow(/symlink/);
  }
});
