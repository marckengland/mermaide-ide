import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Engine } from "@mermaide/engine";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { expect, it, vi } from "vitest";
import { createSpecMapService, documentHash, emptySourceIdentity, SpecEngine, TaskRunner } from "../src/index.ts";

it("never refreshes spec state, runs analysis, or reads excluded documents through the receipt provider", async () => {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "map-isolation-")));
  const folder = path.join(workspace, ".kiro/specs/demo");
  mkdirSync(folder, { recursive: true });
  const documents = { requirements: "# Requirements\n### Requirement 1: Access\n#### Acceptance Criteria\n1. THE app SHALL work.\n", design: "# Design\nOriginal R1.1\n", tasks: "- [ ] 1. Implement\n  - _Requirements: 1.1_\n" };
  for (const [name, text] of Object.entries(documents)) writeFileSync(path.join(folder, `${name}.md`), text);
  const metadata = path.join(folder, "spec.json");
  writeFileSync(metadata, JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: Object.fromEntries(Object.entries(documents).map(([name, text]) => [name, { sha256: documentHash(text), at: "2026-11-02T00:00:00.000Z" }])) }));
  writeFileSync(path.join(folder, "design.md"), "# Design\nDENIED_PRIVATE_CHANGED R1.1\n");
  const before = readFileSync(metadata, "utf8");
  const db = openDatabase(":memory:"); migrate(db);
  const host = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db) });
  const analyze = vi.fn(async () => ({ kind: "unavailable" as const, reason: "must not run" }));
  const specs = new SpecEngine({ workspace, host, analyze });
  const verify = vi.fn(async () => { throw new Error("must not verify"); });
  const runner = new TaskRunner({ workspace, host, specs, verifier: { verify }, estimate: (text) => text.length });
  const receipts = vi.fn((target: { id: string; root: ".mermaide/specs" | ".kiro/specs" }) => runner.receipts(target));
  const options = { workspace, readAllowed: (file: string) => !file.endsWith("design.md"), receipts, evidenceStore: { get: () => undefined }, currentSource: async () => emptySourceIdentity() };
  try {
    const result = await createSpecMapService(options).get("demo", {});
    await specs.idle();
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain("DENIED_PRIVATE_CHANGED");
    expect(analyze).not.toHaveBeenCalled();
    expect(receipts).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
    expect(readFileSync(metadata, "utf8")).toBe(before);
  } finally {
    runner.close(); specs.close(); await host.close(); db.close(); rmSync(workspace, { recursive: true, force: true });
  }
});

it("reads receipt navigation from admitted metadata only and refuses excluded metadata", async () => {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "receipt-isolation-")));
  const folder = path.join(workspace, ".kiro/specs/demo");
  mkdirSync(folder, { recursive: true });
  const design = "# Design\nOriginal R1.1\n";
  const metadata = path.join(folder, "spec.json");
  writeFileSync(path.join(folder, "design.md"), "# Design\nDENIED_CHANGED R1.1\n");
  writeFileSync(path.join(folder, "tasks.md"), "- [ ] 1. Implement\n");
  writeFileSync(metadata, JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: { design: { sha256: documentHash(design), at: "2026-11-02T00:00:00.000Z" } }, runs: { "1": [{ sessionId: "ses_00000000000000000000000000", executor: "mermaide", attempts: 1, verification: "failed", outcome: "failed", at: "2026-11-02T00:00:00.000Z" }] } }));
  const before = readFileSync(metadata, "utf8");
  const db = openDatabase(":memory:"); migrate(db);
  const host = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db) });
  const analyze = vi.fn(async () => ({ kind: "unavailable" as const, reason: "must not run" }));
  const specs = new SpecEngine({ workspace, host, analyze });
  let denied = false;
  const admission: string[] = [];
  const runner = new TaskRunner({ workspace, host, specs, verifier: { verify: async () => { throw new Error("must not verify"); } }, estimate: (text) => text.length, readAccess: (file) => { admission.push(file); return denied || file.endsWith("design.md") ? { allowed: false, reason: "excluded" } : { allowed: true }; } });
  try {
    const result = runner.receipts({ id: "demo", root: ".kiro/specs" }, "1");
    await specs.idle();
    expect(result).toMatchObject({ ok: true, value: [expect.objectContaining({ task: "1", outcome: "failed" })] });
    expect(analyze).not.toHaveBeenCalled();
    expect(admission.length).toBeGreaterThan(0);
    expect(admission.every((file) => file.endsWith("spec.json"))).toBe(true);
    expect(readFileSync(metadata, "utf8")).toBe(before);
    denied = true;
    expect(runner.receipts({ id: "demo", root: ".kiro/specs" }, "1")).toMatchObject({ ok: false });
    expect(readFileSync(metadata, "utf8")).toBe(before);
  } finally {
    runner.close(); specs.close(); await host.close(); db.close(); rmSync(workspace, { recursive: true, force: true });
  }
});
