import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import type { RouteId } from "@mermaide/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CoreCall } from "../../src/chat/store.ts";
import { startCore, type Cleanup } from "./support/live-core.ts";

const ui = vi.hoisted(() => ({ workspace: "", gitPath: "", repositories: [] as unknown[] }));
vi.mock("vscode", () => ({
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  l10n: { t: (text: string) => text },
  workspace: {
    get workspaceFolders() { return [{ uri: { fsPath: ui.workspace } }]; },
    asRelativePath: (uri: { fsPath: string }) => relative(ui.workspace, uri.fsPath),
  },
  extensions: { getExtension: () => ({ isActive: true, exports: { getAPI: () => ({ git: { path: ui.gitPath }, repositories: ui.repositories }) } }) },
}));

import { ReferenceResolver, type TerminalOutput } from "../../src/chat/references.ts";

const exec = promisify(execFile);
const cleanups: Cleanup[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe.skipIf(process.platform === "win32")("configured Git references (FT2)", () => {
  it("uses the Git extension's selected executable when Git is absent from PATH", async () => {
    const core = await startCore(cleanups, { replies: [], files: { ".mermaideignore": "private.txt\n", "public.txt": "baseline\n", "private.txt": "baseline\n" } });
    ui.workspace = core.workspace;
    const installed = (await exec("/usr/bin/which", ["git"])).stdout.trim();
    const selected = join(dirname(core.workspace), "custom git", "selected-git");
    await mkdir(dirname(selected));
    const quoted = `'${installed.replaceAll("'", "'\\''")}'`;
    await writeFile(selected, `#!/bin/sh\nexec ${quoted} "$@"\n`, { mode: 0o755 });
    const run = (...args: string[]) => exec(selected, ["-C", core.workspace, ...args]);
    await run("init");
    await run("add", ".");
    await run("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "baseline");
    await writeFile(join(core.workspace, "public.txt"), "ALLOWED_STAGED_CHANGE\n");
    await writeFile(join(core.workspace, "private.txt"), "EXCLUDED_STAGED_CHANGE\n");
    await run("add", ".");
    await writeFile(join(core.workspace, "public.txt"), "ALLOWED_UNSTAGED_CHANGE\n");
    await writeFile(join(core.workspace, "private.txt"), "EXCLUDED_UNSTAGED_CHANGE\n");
    ui.gitPath = selected;
    ui.repositories = [{ rootUri: { fsPath: core.workspace }, diff: async (cached: boolean) => (await run("diff", ...(cached ? ["--cached"] : []))).stdout }];
    const emptyPath = join(dirname(core.workspace), "empty-path");
    await mkdir(emptyPath);
    vi.stubEnv("PATH", emptyPath);
    const call: CoreCall = (route: RouteId, request) => core.bridge.call(route, request);
    const resolver = new ReferenceResolver({ call, terminals: {} as TerminalOutput });
    const chip = await resolver.pick("git-diff");
    if (!chip) throw new Error("missing Git Diff chip");
    const parts = await resolver.resolve([chip]);
    expect(parts[0]?.text).toContain("ALLOWED_STAGED_CHANGE");
    expect(parts[0]?.text).toContain("ALLOWED_UNSTAGED_CHANGE");
    expect(parts[0]?.text).not.toContain("EXCLUDED_");
  }, 30_000);
});
