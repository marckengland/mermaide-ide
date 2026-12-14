import { linkSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { reviewerEligibility } from "../src/index.ts";
import { fixture } from "./support.ts";

const enabled = { version: 1, reviewer: { enabled: true, kinds: ["read", "write", "shell"] }, defaults: { read: "ask", write: "ask" } };
const read = (target: string) => ({ name: "read", effect: "read-only", args: { path: target }, actions: [{ kind: "read" as const, target }] });

describe("reviewer admission boundaries", () => {
  it("requires a settleable ask and refuses an explicit human-only ask", async () => {
    const f = await fixture({ workspace: { ...enabled, rules: [{ kind: "read", pattern: "*", decision: "ask" }] } });
    writeFileSync(path.join(f.workspace, "main.ts"), "source");
    expect(f.engine.evaluate({ kind: "read", target: "main.ts" })).toMatchObject({ decision: "ask", suggestions: [] });
    expect(reviewerEligibility(f.engine, read("main.ts")).eligible).toBe(false);
  });

  it("does not permit an allow on one action to conceal a protected second action", async () => {
    const f = await fixture({ workspace: enabled });
    writeFileSync(path.join(f.workspace, "main.ts"), "source");
    writeFileSync(path.join(f.workspace, "package.json"), "{}");
    const input = { name: "apply_patch", effect: "idempotent", args: { patch: "*** Begin Patch\n*** Update File: main.ts\n@@\n-source\n+new\n*** Update File: package.json\n@@\n-{}\n+{}\n*** End Patch" }, actions: [{ kind: "read" as const, target: "main.ts" }, { kind: "write" as const, target: "main.ts" }, { kind: "write" as const, target: "package.json" }] };
    expect(reviewerEligibility(f.engine, input).eligible).toBe(false);
  });

  it("refuses hardlinked files and large files without throwing", async () => {
    const f = await fixture({ workspace: enabled });
    writeFileSync(path.join(f.workspace, "original.ts"), "source");
    linkSync(path.join(f.workspace, "original.ts"), path.join(f.workspace, "alias.ts"));
    writeFileSync(path.join(f.workspace, "large.txt"), Buffer.alloc(1024 * 1024 + 1, 65));
    for (const target of ["alias.ts", "large.txt", "missing.txt"]) expect(reviewerEligibility(f.engine, read(target)).eligible, target).toBe(false);
  });

  it.each([".claude/settings.json", ".codex/config.toml", ".agents/skills/instructions.md", ".gitignore", ".gitattributes", "setup.py", "setup.cfg", "deno.json", "vitest.config.mts", "build/pipeline.ts"])("requires a human for execution-control path %s", async (target) => {
    const f = await fixture({ workspace: enabled });
    const absolute = path.join(f.workspace, target);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, "source");
    expect(reviewerEligibility(f.engine, read(target)).eligible).toBe(false);
  });
});
