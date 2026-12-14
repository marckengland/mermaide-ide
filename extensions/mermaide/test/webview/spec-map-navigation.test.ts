import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SpecMapSnapshot } from "@mermaide/protocol";
import { SpecMapNavigator } from "../../src/specs/map-navigation.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function setup() {
  const workspace = mkdtempSync(join(tmpdir(), "mermaide-map-nav-"));
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
  const file = ".mermaide/specs/demo/requirements.md";
  mkdirSync(join(workspace, ".mermaide/specs/demo"), { recursive: true });
  writeFileSync(join(workspace, file), "# Requirements\n\nCriterion\n");
  const snapshot: SpecMapSnapshot = {
    spec: "demo", root: ".mermaide/specs", snapshotId: "a".repeat(64), generatedAt: new Date().toISOString(), omitted: { nodes: 0, edges: 0 },
    nodes: [{ id: "criterion:1.1", kind: "criterion", label: "1.1", state: "unverified", reason: "No evidence", source: { file, line: 2, endLine: 2, sha256: createHash("sha256").update("# Requirements\n\nCriterion\n").digest("hex") }, receipt: null, details: null }],
    edges: [{ id: "declared:1", from: "criterion:1.1", to: "criterion:1.1", kind: "declared", label: "Declared", source: { file, line: 2, endLine: 2, sha256: createHash("sha256").update("# Requirements\n\nCriterion\n").digest("hex") } }],
  };
  let excluded: string | null = null;
  const opened: unknown[] = [];
  const nav = new SpecMapNavigator({ workspace, call: async (route) => {
    if (route === "getSpecMap") return { ok: true, value: snapshot };
    if (route === "checkExclusion") return { ok: true, value: { results: [{ path: file, excluded, ignored: false }] } };
    return { ok: false, error: { status: 404, code: "not_found", message: "No receipt" } };
  }, openSource: async (source) => { opened.push(source); }, openReceipt: async (receipt) => { opened.push(receipt); } });
  const request = { spec: "demo", query: { root: ".mermaide/specs" as const }, snapshotId: snapshot.snapshotId, targetId: "criterion:1.1" };
  return { workspace, file, snapshot, opened, nav, request, exclude: () => { excluded = "excluded by .mermaideignore"; } };
}

describe("Spec Map source admission", () => {
  it("opens the exact source range of a current node and declared edge", async () => {
    const s = setup();
    expect(await s.nav.open(s.request)).toMatchObject({ ok: true });
    expect(await s.nav.open({ ...s.request, targetId: "declared:1" })).toMatchObject({ ok: true });
    expect(s.opened).toEqual([s.snapshot.nodes[0]!.source, s.snapshot.edges[0]!.source]);
  });

  it.each(["snapshot", "target", "content", "excluded", "traversal", "symlink"])("refuses a changed or forged %s without opening anything", async (kind) => {
    const s = setup();
    const request = { ...s.request };
    if (kind === "snapshot") request.snapshotId = "b".repeat(64);
    if (kind === "target") request.targetId = "forged";
    if (kind === "content") writeFileSync(join(s.workspace, s.file), "Moved source\n");
    if (kind === "excluded") s.exclude();
    if (kind === "traversal") s.snapshot.nodes[0]!.source!.file = "../outside.md";
    if (kind === "symlink") {
      const outside = mkdtempSync(join(tmpdir(), "mermaide-map-outside-"));
      cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
      writeFileSync(join(outside, "outside.md"), "# Requirements\n\nCriterion\n");
      symlinkSync(join(outside, "outside.md"), join(s.workspace, "link.md"));
      s.snapshot.nodes[0]!.source!.file = "link.md";
    }
    expect(await s.nav.open(request)).toMatchObject({ ok: false });
    expect(s.opened).toEqual([]);
  });
});
