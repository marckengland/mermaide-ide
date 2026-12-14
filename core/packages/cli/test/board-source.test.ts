import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createBoardSource } from "../src/board-source.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-board-source-"))); roots.push(workspace);
  const folder = join(workspace, ".mermaide/specs/demo"); mkdirSync(folder, { recursive: true });
  const documents = { requirements: "# Requirements\n1. THE Fixture SHALL retain sources.\n", design: "# Design\n## Source identity (R1.1)\nBounded reads.\n", tasks: "# Tasks\n- [ ] 1.1 Independent leaf\n  - _Requirements: 1.1_\n" };
  for (const [name, text] of Object.entries(documents)) writeFileSync(join(folder, name + ".md"), text);
  writeFileSync(join(folder, "spec.json"), JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: Object.fromEntries(Object.entries(documents).map(([name, text]) => [name, { sha256: createHash("sha256").update(text).digest("hex"), at: new Date().toISOString() }])) }));
  let denied = "";
  const source = createBoardSource({ workspace, readAllowed: file => file !== denied, approvedTasks: async hash => hash === createHash("sha256").update(documents.tasks).digest("hex") ? documents.tasks : null });
  return { workspace, folder, source, documents, target: { spec: "demo", root: ".mermaide/specs" as const, task: "1.1" }, deny: (file: string) => { denied = file; } };
}

it("binds full approved inputs while normalizing only managed task markers", async () => {
  const h = fixture(), hash = await h.source.capture(h.target);
  expect(hash).toMatch(/^[a-f0-9]{64}$/);
  writeFileSync(join(h.folder, "tasks.md"), h.documents.tasks.replace("[ ]", "[-]"));
  expect(await h.source.capture(h.target)).toBe(hash);
  writeFileSync(join(h.folder, "requirements.md"), h.documents.requirements + "Changed obligation.\n");
  await expect(h.source.capture(h.target)).rejects.toThrow("changed since approval");
  expect(await h.source.candidates()).toEqual([]);
});

it("rechecks read policy and refuses linked, oversized or unapproved inputs", async () => {
  const h = fixture(), design = join(h.folder, "design.md");
  h.deny(design); await expect(h.source.capture(h.target)).rejects.toThrow("excluded");
  h.deny(""); unlinkSync(design); const foreign = join(h.workspace, "private.txt"); writeFileSync(foreign, "not board data"); symlinkSync(foreign, design);
  await expect(h.source.capture(h.target)).rejects.toThrow("linked");
  unlinkSync(design); writeFileSync(design, "x".repeat(2 * 1024 * 1024 + 1));
  await expect(h.source.capture(h.target)).rejects.toThrow("limit");
  writeFileSync(design, h.documents.design); writeFileSync(join(h.folder, "spec.json"), JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: {} }));
  await expect(h.source.capture(h.target)).rejects.toThrow("require approval");
});
