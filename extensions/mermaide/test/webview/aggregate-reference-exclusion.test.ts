import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { Session, type RouteId } from "@mermaide/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CoreCall } from "../../src/chat/store.ts";
import { startCore, until, type Cleanup } from "./support/live-core.ts";

const ui = vi.hoisted(() => ({ workspace: "", repositories: [] as unknown[], diagnostics: new Map<string, unknown[]>(), diagnosticReads: [] as string[] }));
vi.mock("vscode", () => ({
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  l10n: { t: (text: string) => text },
  workspace: {
    get workspaceFolders() { return [{ uri: { fsPath: ui.workspace } }]; },
    asRelativePath: (uri: { fsPath: string }) => relative(ui.workspace, uri.fsPath),
  },
  extensions: { getExtension: () => ({ isActive: true, exports: { getAPI: () => ({ repositories: ui.repositories }) } }) },
  languages: {
    getDiagnostics: (uri?: { fsPath: string }) => {
      if (!uri) return [...ui.diagnostics].map(([fsPath, diagnostics]) => [{ fsPath, scheme: "file" }, diagnostics]);
      ui.diagnosticReads.push(uri.fsPath);
      return ui.diagnostics.get(uri.fsPath) ?? [];
    },
  },
}));

import { ReferenceResolver, type TerminalOutput } from "../../src/chat/references.ts";

const git = promisify(execFile);
const cleanups: Cleanup[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  ui.repositories = [];
  ui.diagnostics.clear();
  ui.diagnosticReads = [];
});

describe("aggregate reference exclusions (FT2)", () => {
  it("omits an excluded tracked file before reading its diffs and diagnostics, while allowed content reaches the model", async () => {
    const core = await startCore(cleanups, { replies: [{ pieces: ["Reviewed."] }], files: { ".mermaideignore": "private.txt\n", "private.txt": "private baseline\n", "public.txt": "public baseline\n" } });
    ui.workspace = core.workspace;
    const run = (...args: string[]) => git("git", ["-C", core.workspace, ...args]);
    await run("init");
    await run("add", ".");
    await run("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "baseline");
    await writeFile(join(core.workspace, "private.txt"), "PRIVATE_STAGED_CHANGE\n");
    await writeFile(join(core.workspace, "public.txt"), "PUBLIC_STAGED_CHANGE\n");
    await run("add", ".");
    await writeFile(join(core.workspace, "private.txt"), "PRIVATE_UNSTAGED_CHANGE\n");
    await writeFile(join(core.workspace, "public.txt"), "PUBLIC_UNSTAGED_CHANGE\n");
    ui.repositories = [{ rootUri: { fsPath: core.workspace }, diff: async (cached: boolean) => (await run("diff", ...(cached ? ["--cached"] : []))).stdout }];
    for (const name of ["private", "public"]) ui.diagnostics.set(join(core.workspace, `${name}.txt`), [{ severity: 0, range: { start: { line: 0, character: 0 } }, message: `${name.toUpperCase()}_DIAGNOSTIC` }]);
    const call: CoreCall = (route: RouteId, request) => core.bridge.call(route, request);
    const resolver = new ReferenceResolver({ call, terminals: {} as TerminalOutput });
    const chips = await Promise.all([resolver.pick("git-diff"), resolver.pick("problems")]);
    const parts = await resolver.resolve(chips.flatMap((chip) => chip ? [chip] : []));
    const text = parts.map((part) => part.text).join("\n");
    expect(text).not.toContain("PRIVATE_");
    expect(text).toContain("PUBLIC_STAGED_CHANGE");
    expect(text).toContain("PUBLIC_UNSTAGED_CHANGE");
    expect(text).toContain("PUBLIC_DIAGNOSTIC");
    expect(ui.diagnosticReads).toEqual([join(core.workspace, "public.txt")]);
    expect(await readFile(join(core.workspace, "private.txt"), "utf8")).toBe("PRIVATE_UNSTAGED_CHANGE\n");
    const created = await core.bridge.call("createSession", { body: { mode: "autopilot" } });
    if (!created.ok) throw new Error(created.error.message);
    const session = Session.parse(created.value);
    const sent = await core.bridge.call("createTurn", { params: { id: session.id }, body: { prompt: "Review these changes", references: parts } });
    expect(sent.ok).toBe(true);
    await until(() => core.bodies.length > 0, "the allowed aggregate references to reach the model");
    expect(JSON.stringify(core.bodies)).toContain("PUBLIC_DIAGNOSTIC");
    expect(JSON.stringify(core.bodies)).toContain("PUBLIC_UNSTAGED_CHANGE");
    expect(JSON.stringify(core.bodies)).not.toContain("PRIVATE_");
  }, 30_000);
});
