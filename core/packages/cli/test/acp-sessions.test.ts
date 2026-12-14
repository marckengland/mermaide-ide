import { chmodSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { MemorySessions, SessionBinding } from "@mermaide/acp";
import { acpSessions } from "../src/acp.ts";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() { const dir = realpathSync(mkdtempSync(join(tmpdir(), "acp-binding-"))); roots.push(dir); return dir; }

it("persists only validated workspace-scoped identities and modes with private file permissions", () => {
  const dir = fixture(), hash = "a".repeat(32), id = "ses_" + "a".repeat(26);
  const first = new MemorySessions(acpSessions(dir, hash));
  const binding = SessionBinding.parse({ id, coreId: "ses_" + "b".repeat(26), cwd: dir, mode: "plan", boundMode: "plan" });
  first.set(binding); binding.mode = "vibe";
  expect(new MemorySessions(acpSessions(dir, hash)).get(id)).toMatchObject({ id, mode: "plan", boundMode: "plan" });
  expect(statSync(join(dir, "acp", hash, id + ".json")).mode & 0o777).toBe(0o600);
  expect(() => acpSessions(dir, "../outside")).toThrow();
  expect(() => first.get("../../escape")).toThrow();
});

it("refuses readable bindings and symlinked workspace stores", () => {
  const dir = fixture(), hash = "b".repeat(32), id = "ses_" + "c".repeat(26);
  const store = acpSessions(dir, hash);
  store.write(SessionBinding.parse({ id, coreId: id, cwd: dir, mode: "vibe", boundMode: "vibe" }));
  chmodSync(join(dir, "acp", hash, id + ".json"), 0o644); expect(() => store.read(id)).toThrow(/Unsafe/);
  symlinkSync(join(dir, "acp", hash), join(dir, "acp", "c".repeat(32)));
  expect(() => acpSessions(dir, "c".repeat(32))).toThrow(/symlink/);
});
