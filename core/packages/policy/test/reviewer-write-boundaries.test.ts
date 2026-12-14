import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { reviewerEligibility } from "../src/index.ts";
import { fixture } from "./support.ts";

const enabled = { version: 1, reviewer: { enabled: true, kinds: ["read", "write"] }, defaults: { read: "ask", write: "ask" } };
const actions = (target: string) => [{ kind: "read" as const, target }, { kind: "write" as const, target }];

describe("reviewer workspace writes", () => {
  it("admits a bounded production patch declaration to ordinary source files", async () => {
    const f = await fixture({ workspace: enabled });
    writeFileSync(path.join(f.workspace, "main.ts"), "source");
    const args = { patch: "*** Begin Patch\n*** Update File: main.ts\n@@\n-source\n+new\n*** End Patch" };
    expect(reviewerEligibility(f.engine, { name: "apply_patch", effect: "idempotent", args, actions: actions("main.ts") }).eligible).toBe(true);
  });

  it("does not create executable headers through edit or patch tools", async () => {
    const f = await fixture({ workspace: enabled });
    writeFileSync(path.join(f.workspace, "main.ts"), "source");
    const edit = { name: "edit", effect: "idempotent", args: { path: "main.ts", oldText: "source", newText: "#!/usr/bin/env node\nsource" }, actions: actions("main.ts") };
    const patch = { name: "apply_patch", effect: "idempotent", args: { patch: "*** Begin Patch\n*** Add File: new.ts\n+#!/usr/bin/env node\n+source\n*** End Patch" }, actions: actions("new.ts") };
    expect(reviewerEligibility(f.engine, edit).eligible).toBe(false);
    expect(reviewerEligibility(f.engine, patch).eligible).toBe(false);
  });

  it.each([".env.local", ".git/config", ".mermaide/settings.yaml", ".kiro/settings.json", ".vscode/tasks.json", ".github/workflows/test.yaml", "node_modules/pkg/index.js", ".ssh/id_rsa", "credentials.json", "AGENTS.md", "nested/CLAUDE.md", "SKILL.md", "package.json", "package-lock.json", "Makefile", "vite.config.ts", "scripts/build.sh"])("rejects settleable default asks on protected target %s", async (target) => {
    const f = await fixture({ workspace: enabled });
    const absolute = path.join(f.workspace, target);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, "source");
    expect(reviewerEligibility(f.engine, { name: "write", effect: "idempotent", args: { path: target, content: "new" }, actions: actions(target) }).eligible).toBe(false);
  });
});
