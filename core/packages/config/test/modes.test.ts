// Task 4.2: connector modes (R32.3, design: "Modes"). Off, Read in place, Import once (with
// lock.json hashes), Two-way sync in both directions, conflict detection, the three-way diff, and
// resolving a conflict. Every test runs on temp copies; the real `~/.kiro` isn't touched.
import { existsSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentsMdConnector, ConfigService, KiroConnector, readLock, sha256, threeWayDiff, type ConfigServiceOptions } from "../src/index.ts";
import { ExternalConnector } from "../src/external-connectors.ts";
import { kiroFixture, treeHashes } from "./kiro-fixture.ts";
import { tempDirs, writeTree, type Dirs } from "./support.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const service = (dirs: Dirs, extra: Partial<ConfigServiceOptions> = {}) => new ConfigService({ workspace: dirs.workspace, userConfigDir: dirs.userDir, home: dirs.home, connectors: [new KiroConnector()], syncBaseDir: path.join(dirs.root, "data", "connectors", "base"), ...extra });
const read = (file: string) => readFileSync(file, "utf8");
const modeIn = (dirs: Dirs) => (parseYaml(read(path.join(dirs.workspace, ".mermaide", "connectors.yaml"))) as { connectors: Record<string, { mode: string }> }).connectors;

/** A small Kiro workspace for sync: two steering files, a hook, and a spec. */
function syncFixture(): Dirs {
  const dirs = tempDirs();
  cleanups.push(() => rmSync(dirs.root, { recursive: true, force: true }));
  writeTree(path.join(dirs.workspace, ".kiro"), {
    "steering/tech.md": "---\ninclusion: always\n---\n# Tech\n- Node 24\n- TypeScript\n- Vitest\n",
    "steering/style.md": "---\ninclusion: manual\n---\n# Style\n",
    "hooks/lint.json": { version: "v1", hooks: [{ name: "Lint", trigger: "PostFileSave", action: { type: "command", command: "npm run lint" } }] },
    "hooks/commit.kiro.hook": { enabled: true, name: "Commit", version: "1", when: { type: "agentStop" }, then: { type: "askAgent", prompt: "Commit." } },
    "specs/login/requirements.md": "# Requirements\n",
  });
  writeTree(path.join(dirs.workspace, ".mermaide"), { "connectors.yaml": "version: 1\n# Kiro stays in step with .mermaide\nconnectors:\n  kiro: { mode: sync }\n" });
  return dirs;
}

describe("connector modes", () => {
  it("Off loads nothing and writes nothing; Read in place loads without copying", async () => {
    const dirs = kiroFixture(cleanups);
    const before = treeHashes(path.join(dirs.workspace, ".kiro"));
    const readConfig = await service(dirs).compile();
    expect(readConfig.connectors.map((state) => [state.scope, state.mode, state.active])).toEqual([["workspace", "read", "read"], ["user", "read", "read"]]);
    expect(readConfig.items.some((item) => item.source.connector === "kiro")).toBe(true);
    expect(existsSync(path.join(dirs.workspace, ".mermaide"))).toBe(false);

    const config = service(dirs);
    await config.setMode("kiro", "off");
    const off = await config.compile();
    expect(off.connectors.map((state) => [state.scope, state.mode, state.loaded])).toEqual([["workspace", "off", false], ["user", "off", false]]);
    expect(off.items.some((item) => item.source.connector === "kiro")).toBe(false);
    expect(read(path.join(dirs.workspace, ".mermaide", "connectors.yaml"))).toBe("version: 1\nconnectors:\n  kiro:\n    mode: off\n");
    expect(treeHashes(path.join(dirs.workspace, ".kiro"))).toEqual(before);
  });

  it("Import once copies both scopes into .mermaide, converts Kiro-only formats, records hashes in lock.json, and turns the connector off", async () => {
    const dirs = kiroFixture(cleanups);
    const kiro = path.join(dirs.workspace, ".kiro");
    const before = { workspace: treeHashes(kiro), home: treeHashes(path.join(dirs.home, ".kiro")) };
    const config = service(dirs);
    const { imported, snapshot } = await config.setMode("kiro", "import");
    const ws = path.join(dirs.workspace, ".mermaide");
    // A hook that runs by hand has no Mermaide equivalent, so it's reported, not copied.
    expect(imported?.skipped).toEqual([{ scope: "workspace", from: path.join(kiro, "hooks", "http-call-validation.kiro.hook"), to: path.join(ws, "hooks", "http-call-validation.json"), reason: expect.stringContaining('"userTriggered"') }]);
    // This repo's spec folder is copied whole, whatever it holds today.
    const specFiles = Object.keys(treeHashes(path.join(kiro, "specs"))).map((file) => ["workspace", path.join("workspace", ".mermaide", "specs", ...file.split("/"))]);
    expect(specFiles.length).toBeGreaterThan(3);
    expect(imported?.copied.map((file) => [file.scope, path.relative(dirs.root, file.to)]).sort()).toEqual([...specFiles, ...
      [
        ["user", "home/.mermaide/hooks/check-skills-first.json"],
        ["user", "home/.mermaide/steering/principles-design.md"],
        ["workspace", "workspace/.mermaide/agents/reviewer.md"],
        ["workspace", "workspace/.mermaide/agents/worker.md"],
        // This repo's own hook and steering (.kiro/hooks/check-on-stop.json, .kiro/steering/verification.md).
        ["workspace", "workspace/.mermaide/hooks/check-on-stop.json"],
        ["workspace", "workspace/.mermaide/hooks/commit-after-task.json"],
        ["workspace", "workspace/.mermaide/hooks/guard-writes.json"],
        ["workspace", "workspace/.mermaide/hooks/lint-on-save.json"],
        ["workspace", "workspace/.mermaide/hooks/python-review.json"],
        ["workspace", "workspace/.mermaide/hooks/web-audit.json"],
        ["workspace", "workspace/.mermaide/hooks/write-guard.json"],
        ["workspace", "workspace/.mermaide/permissions.yaml"],
        ["workspace", "workspace/.mermaide/settings/mcp.json"],
        ["workspace", "workspace/.mermaide/skills/defuddle/SKILL.md"],
        ["workspace", "workspace/.mermaide/skills/defuddle/references/cli.md"],
        ["workspace", "workspace/.mermaide/steering/tech-stack.md"],
        ["workspace", "workspace/.mermaide/steering/typescript.md"],
        ["workspace", "workspace/.mermaide/steering/verification.md"],
      ].map(([scope, file]) => [scope, path.join(...(file ?? "").split("/"))]),
    ].sort());
    // Same-format files are copied byte for byte; the IDE hook, the CLI agent, and Kiro's permission rules are converted.
    expect(read(path.join(ws, "steering", "typescript.md"))).toBe(read(path.join(kiro, "steering", "typescript.md")));
    expect(JSON.parse(read(path.join(ws, "hooks", "commit-after-task.json")))).toEqual({ version: "v1", hooks: [expect.objectContaining({ trigger: "PostTaskExec", action: { type: "agent", prompt: "A spec task was just completed. Stage and commit." } })] });
    expect(read(path.join(ws, "agents", "worker.md"))).toMatch(/^---\nname: worker\ndescription: "A dispatched worker: does one work item's actual work."\ntools:\n {2}- read\n[\s\S]*---\n# Worker\n\nDo exactly one work item.\n$/);
    expect(parseYaml(read(path.join(ws, "permissions.yaml")))).toMatchObject({ version: 1, rules: expect.arrayContaining([{ kind: "shell", decision: "deny", pattern: "rm -rf *" }]) });
    // lock.json has the hash of each source and its copy.
    const lock = readLock(ws);
    const entry = (id: string) => lock.items.find((item) => item.id === id);
    const tsSource = sha256(readFileSync(path.join(kiro, "steering", "typescript.md")));
    expect(entry("import:kiro:steering/typescript.md")).toEqual({ id: "import:kiro:steering/typescript.md", kind: "sync", source: "kiro:.kiro/steering/typescript.md", files: { "kiro:.kiro/steering/typescript.md": tsSource, "mermaide:steering/typescript.md": tsSource } });
    expect(entry("import:kiro:agents/worker.md")?.files).toEqual({ "kiro:.kiro/agents/worker.json": sha256(readFileSync(path.join(kiro, "agents", "worker.json"))), "mermaide:agents/worker.md": sha256(readFileSync(path.join(ws, "agents", "worker.md"))) });
    expect(readLock(dirs.userDir).items.map((item) => item.id)).toEqual(["import:kiro:hooks/check-skills-first.json", "import:kiro:steering/principles-design.md"]);
    // The connector is off now: the items come from .mermaide, and every imported file validates.
    expect(modeIn(dirs)).toEqual({ kiro: { mode: "off" } });
    expect(snapshot.connectors.every((state) => !state.loaded)).toBe(true);
    expect(snapshot.items.some((item) => item.source.connector === "kiro")).toBe(false);
    expect(snapshot.effective.find((item) => item.id === "agent:worker")).toMatchObject({ source: { connector: "mermaide" }, data: { tools: ["read", "write", "shell", "web", "mcp:kirocrew-cron"] } });
    expect(snapshot.problems).toEqual([]);
    expect({ workspace: treeHashes(kiro), home: treeHashes(path.join(dirs.home, ".kiro")) }).toEqual(before);

    // Importing again never overwrites a file that changed in .mermaide.
    writeTree(ws, { "steering/typescript.md": "# Edited in Mermaide\n" });
    const again = await config.importConnector("kiro");
    expect(again.imported.skipped).toContainEqual({ scope: "workspace", from: path.join(kiro, "steering", "typescript.md"), to: path.join(ws, "steering", "typescript.md"), reason: "a different file is already there in .mermaide" });
    expect(again.imported.skipped).toHaveLength(2);
    expect(read(path.join(ws, "steering", "typescript.md"))).toBe("# Edited in Mermaide\n");
  });

  it("Two-way sync copies changes both ways, records both sides' hashes, and loads the synced items once", async () => {
    const dirs = syncFixture();
    const kiro = path.join(dirs.workspace, ".kiro");
    const ws = path.join(dirs.workspace, ".mermaide");
    const config = service(dirs);
    const first = await config.compile();
    // The first pass copies Kiro's same-format files; the IDE hook stays read in place.
    expect(read(path.join(ws, "steering", "tech.md"))).toBe(read(path.join(kiro, "steering", "tech.md")));
    expect(existsSync(path.join(ws, "specs", "login", "requirements.md"))).toBe(true);
    expect(existsSync(path.join(ws, "hooks", "commit.json"))).toBe(false);
    expect(first.connectors.find((state) => state.scope === "workspace")).toMatchObject({ mode: "sync", active: "sync", loaded: true });
    expect(first.items.filter((item) => item.id === "steering:tech").map((item) => item.source.connector)).toEqual(["mermaide"]);
    expect(first.effective.find((item) => item.id === "hook:commit")?.source.connector).toBe("kiro");
    expect(first.conflicts).toEqual([]);
    const hash = sha256(readFileSync(path.join(kiro, "steering", "tech.md")));
    expect(readLock(ws).items.find((item) => item.id === "sync:kiro:steering/tech.md")).toEqual({ id: "sync:kiro:steering/tech.md", kind: "sync", source: "kiro:.kiro/steering/tech.md", files: { "kiro:.kiro/steering/tech.md": hash, "mermaide:steering/tech.md": hash } });

    // Kiro → Mermaide.
    writeTree(kiro, { "steering/tech.md": "---\ninclusion: always\n---\n# Tech\n- Node 24\n- TypeScript\n- Vitest\n- Playwright\n" });
    await config.compile();
    expect(read(path.join(ws, "steering", "tech.md"))).toContain("- Playwright\n");
    // Mermaide → Kiro, including a file that's new in .mermaide.
    writeTree(ws, { "steering/style.md": "---\ninclusion: manual\n---\n# Style, edited\n", "steering/new.md": "# New in Mermaide\n" });
    await config.compile();
    expect(read(path.join(kiro, "steering", "style.md"))).toBe("---\ninclusion: manual\n---\n# Style, edited\n");
    expect(read(path.join(kiro, "steering", "new.md"))).toBe("# New in Mermaide\n");
    const lock = readLock(ws);
    expect(lock.items.find((item) => item.id === "sync:kiro:steering/new.md")?.files).toEqual({ "kiro:.kiro/steering/new.md": sha256("# New in Mermaide\n"), "mermaide:steering/new.md": sha256("# New in Mermaide\n") });
    // A deletion on one side is carried to the other.
    unlinkSync(path.join(kiro, "steering", "new.md"));
    await config.compile();
    expect(existsSync(path.join(ws, "steering", "new.md"))).toBe(false);
    expect(readLock(ws).items.some((item) => item.id === "sync:kiro:steering/new.md")).toBe(false);
    // A pass with nothing changed writes nothing.
    const settled = { kiro: treeHashes(kiro), ws: treeHashes(ws) };
    await config.compile();
    expect({ kiro: treeHashes(kiro), ws: treeHashes(ws) }).toEqual(settled);
  });

  it("detects a conflict when both sides changed, overwrites neither, and shows a three-way diff", async () => {
    const dirs = syncFixture();
    const kiro = path.join(dirs.workspace, ".kiro");
    const ws = path.join(dirs.workspace, ".mermaide");
    const config = service(dirs);
    await config.compile();
    const ours = "---\ninclusion: always\n---\n# Tech\n- Node 24.21\n- TypeScript\n- Vitest\n";
    const theirs = "---\ninclusion: always\n---\n# Tech\n- Node 22\n- TypeScript\n- Vitest\n- Playwright\n";
    writeTree(ws, { "steering/tech.md": ours });
    writeTree(kiro, { "steering/tech.md": theirs });
    const [conflict, ...rest] = await config.conflicts();
    expect(rest).toEqual([]);
    expect(conflict).toMatchObject({ id: "sync:kiro:steering/tech.md", connector: "kiro", mermaidePath: path.join(ws, "steering", "tech.md"), toolPath: path.join(kiro, "steering", "tech.md"), base: "---\ninclusion: always\n---\n# Tech\n- Node 24\n- TypeScript\n- Vitest\n", ours, theirs });
    expect(conflict?.diff).toEqual({
      baseKnown: true,
      conflicts: 1,
      chunks: [
        { kind: "same", lines: ["---", "inclusion: always", "---", "# Tech"] },
        { kind: "conflict", base: ["- Node 24"], ours: ["- Node 24.21"], theirs: ["- Node 22"] },
        { kind: "same", lines: ["- TypeScript", "- Vitest"] },
        { kind: "theirs", base: [], lines: ["- Playwright"] },
      ],
    });
    // Nothing was overwritten, and the conflict stays until it's resolved.
    expect(read(path.join(ws, "steering", "tech.md"))).toBe(ours);
    expect(read(path.join(kiro, "steering", "tech.md"))).toBe(theirs);
    expect((await config.compile()).conflicts.map((entry) => entry.id)).toEqual(["sync:kiro:steering/tech.md"]);

    // Resolving writes the choice to both sides and records it.
    const merged = "---\ninclusion: always\n---\n# Tech\n- Node 24.21\n- TypeScript\n- Vitest\n- Playwright\n";
    const after = await config.resolve("sync:kiro:steering/tech.md", { take: "merged", content: merged });
    expect(after.conflicts).toEqual([]);
    expect(read(path.join(ws, "steering", "tech.md"))).toBe(merged);
    expect(read(path.join(kiro, "steering", "tech.md"))).toBe(merged);
    expect(readLock(ws).items.find((item) => item.id === "sync:kiro:steering/tech.md")?.files).toEqual({ "kiro:.kiro/steering/tech.md": sha256(merged), "mermaide:steering/tech.md": sha256(merged) });
    await expect(config.resolve("sync:kiro:steering/tech.md", { take: "tool" })).rejects.toMatchObject({ kind: "not_found" });
  });

  it("treats files that differ before the first sync as a conflict without a base, and resolves by taking a side", async () => {
    const dirs = syncFixture();
    writeTree(path.join(dirs.workspace, ".mermaide"), { "steering/style.md": "# Style from Mermaide\n" });
    const config = service(dirs);
    const [conflict] = await config.conflicts();
    expect(conflict).toMatchObject({ id: "sync:kiro:steering/style.md", base: null });
    expect(conflict?.diff).toEqual({ baseKnown: false, conflicts: 1, chunks: [{ kind: "conflict", base: [], ours: ["# Style from Mermaide"], theirs: ["---", "inclusion: manual", "---", "# Style"] }] });
    await config.resolve("sync:kiro:steering/style.md", { take: "tool" });
    expect(read(path.join(dirs.workspace, ".mermaide", "steering", "style.md"))).toBe("---\ninclusion: manual\n---\n# Style\n");
    expect(await config.conflicts()).toEqual([]);
  });

  it("keeps the user's ~/.kiro read in place under two-way sync, and refuses modes a connector doesn't support", async () => {
    const dirs = syncFixture();
    writeTree(path.join(dirs.home, ".kiro"), { "steering/mine.md": "# Mine\n" });
    const before = treeHashes(path.join(dirs.home, ".kiro"));
    const config = service(dirs);
    const snapshot = await config.compile();
    expect(snapshot.connectors.map((state) => [state.scope, state.mode, state.active])).toEqual([["workspace", "sync", "sync"], ["user", "sync", "read"]]);
    expect(snapshot.effective.find((item) => item.id === "steering:mine")).toMatchObject({ scope: "user", source: { connector: "kiro" } });
    expect(treeHashes(path.join(dirs.home, ".kiro"))).toEqual(before);
    expect(existsSync(path.join(dirs.userDir, "steering"))).toBe(false);
    await expect(config.setMode("claude", "read")).rejects.toMatchObject({ kind: "not_found" });
    await expect(service(dirs, { connectors: [new AgentsMdConnector()] }).setMode("agents-md", "sync")).rejects.toMatchObject({ kind: "invalid_input" });
    // connectors.yaml keeps its comment when a mode changes.
    await config.setMode("kiro", "read");
    expect(read(path.join(dirs.workspace, ".mermaide", "connectors.yaml"))).toContain("# Kiro stays in step with .mermaide");
    expect(modeIn(dirs)).toEqual({ kiro: { mode: "read" } });
  });

  it("ignores session churn but reloads settings and new skills even in mixed event batches", async () => {
    const dirs = syncFixture();
    writeTree(dirs.home, { ".codex/sessions/old.jsonl": "", ".claude/projects/old.jsonl": "" });
    const watchers = new Map<string, (events: { path: string }[]) => void>();
    const config = service(dirs, {
      connectors: [new ExternalConnector("codex"), new ExternalConnector("claude")],
      watch(dir, onChange) {
        watchers.set(dir, onChange);
        return { dispose: () => watchers.delete(dir) };
      },
    });
    try {
      await config.compile();
      config.startWatching();
      const codex = watchers.get(path.join(dirs.home, ".codex"))!;
      const claude = watchers.get(path.join(dirs.home, ".claude"))!;
      const compile = vi.spyOn(config, "compile");
      vi.useFakeTimers();
      codex([{ path: "sessions/new.jsonl" }, { path: "state.sqlite-wal" }]);
      claude([{ path: "projects/new.jsonl" }]);
      await vi.advanceTimersByTimeAsync(500);
      expect(compile).not.toHaveBeenCalled();
      for (const [emit, file] of [[codex, "config.toml"], [codex, "skills/new/SKILL.md"], [claude, "settings.json"], [claude, "agents/reviewer.md"], [claude, ".mcp.json"]] as const) {
        compile.mockClear();
        emit([{ path: "history.jsonl" }, { path: file }]);
        await vi.advanceTimersByTimeAsync(500);
        expect(compile).toHaveBeenCalledOnce();
      }
    } finally {
      vi.useRealTimers();
      config.close();
    }
  });

  it("recompiles when a watched folder changes, so a permission edit reaches the policy on save", async () => {
    const dirs = syncFixture();
    const watchers = new Map<string, () => void>();
    const config = service(dirs, { watch: (dir, onChange) => {
      watchers.set(dir, onChange);
      return { dispose: () => watchers.delete(dir) };
    }, watchDebounceMs: 5 });
    const layers: number[] = [];
    config.onPermissionsChanged((next) => layers.push(next.length));
    await config.compile();
    config.startWatching();
    expect([...watchers.keys()].sort()).toEqual([dirs.userDir, path.join(dirs.workspace, ".kiro", "hooks"), path.join(dirs.workspace, ".kiro", "specs"), path.join(dirs.workspace, ".kiro", "steering"), path.join(dirs.workspace, ".mermaide")]);
    writeTree(path.join(dirs.workspace, ".mermaide"), { "permissions.yaml": "version: 1\nrules:\n  - { kind: shell, decision: deny, pattern: 'curl *' }\n" });
    watchers.get(path.join(dirs.workspace, ".mermaide"))?.();
    await expect.poll(() => layers, { timeout: 2000 }).toEqual([1]);
    config.close();
    expect(watchers.size).toBe(0);
  });
});

describe("the three-way diff", () => {
  it("merges changes on different lines, and marks the same change on both sides", () => {
    const base = "a\nb\nc\nd\n";
    expect(threeWayDiff({ base, ours: "A\nb\nc\nd\n", theirs: "a\nb\nc\nD\n" })).toEqual({
      baseKnown: true,
      conflicts: 0,
      chunks: [
        { kind: "ours", base: ["a"], lines: ["A"] },
        { kind: "same", lines: ["b", "c"] },
        { kind: "theirs", base: ["d"], lines: ["D"] },
      ],
      merged: "A\nb\nc\nD\n",
    });
    expect(threeWayDiff({ base, ours: "a\nB\nc\nd\n", theirs: "a\nB\nc\nd\n" })).toMatchObject({ conflicts: 0, merged: "a\nB\nc\nd\n", chunks: [{ kind: "same" }, { kind: "both", base: ["b"], lines: ["B"] }, { kind: "same" }] });
    expect(threeWayDiff({ base: "", ours: "", theirs: "" })).toEqual({ baseKnown: true, conflicts: 0, chunks: [], merged: "" });
  });

  it("marks a deletion against an edit as a conflict", () => {
    expect(threeWayDiff({ base: "a\nb\nc\n", ours: "a\nc\n", theirs: "a\nB\nc\n" }).chunks).toEqual([
      { kind: "same", lines: ["a"] },
      { kind: "conflict", base: ["b"], ours: [], theirs: ["B"] },
      { kind: "same", lines: ["c"] },
    ]);
  });
});
