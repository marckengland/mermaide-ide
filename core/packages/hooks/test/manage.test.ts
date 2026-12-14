// Task 4.6: the Hooks view's Core side over the real config compiler and Kiro connector. Listing
// (scope, file, trigger, matcher, action, enabled, problems), create, update, enable and disable,
// and delete in workspace and user `.mermaide/hooks/*.json`, each checked against the schema
// before anything is written and in force in the hooks engine right after (no restart); Kiro's
// files read in place are read-only, and under Two-way sync their `.mermaide` copies can be
// edited and the change syncs back.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { builtInConnectors, ConfigService } from "@mermaide/config";
import { NO_HOOK_CAUSE } from "@mermaide/engine";
import { afterAll, describe, expect, it } from "vitest";
import { HookManager, serializeHookFile, STARTER_FILE } from "../src/index.ts";
import { setup } from "./support.ts";

const env = await setup();
afterAll(() => rmSync(env.base, { recursive: true, force: true }));

let n = 0;
/** A fresh workspace and home under the test's base, with files written into them. */
function fixture(files: Readonly<Record<string, unknown>> = {}) {
  const root = join(env.ws, `case-${++n}`);
  const workspace = join(root, "ws");
  const home = join(root, "home");
  for (const dir of [workspace, join(home, ".mermaide")]) mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    const target = file.startsWith("~/") ? join(home, file.slice(2)) : join(workspace, file);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, typeof content === "string" ? content : serializeHookFile(content));
  }
  const config = new ConfigService({ workspace, userConfigDir: join(home, ".mermaide"), home, connectors: builtInConnectors(), syncBaseDir: join(root, "base") });
  const engine = env.engine(() => config.last?.effective ?? []);
  return { workspace, home, config, engine, manager: new HookManager({ config, engine }) };
}

const lint = { name: "Lint on save", trigger: "PostFileSave", matcher: "\\.(ts|tsx)$", action: { type: "command", command: "npm run lint", timeout: 60 } };
const remind = { name: "Remind", trigger: "SessionStart", action: { type: "agent", prompt: "Read the README first." } };

describe("HookManager", () => {
  it("lists workspace and user hooks, disabled ones too, with their files and the files that don't load", async () => {
    const { workspace, home, manager } = fixture({
      ".mermaide/hooks/lint.json": { version: "v1", hooks: [lint, { ...remind, enabled: false }] },
      "~/.mermaide/hooks/mine.json": { version: "v1", hooks: [remind] },
      ".mermaide/hooks/broken.json": { version: "v1", hooks: [{ name: "x", trigger: "OnSave", action: { type: "command", command: "true" } }] },
      ".mermaide/hooks/regex.json": { version: "v1", hooks: [{ name: "bad", trigger: "PreToolUse", matcher: "(", action: { type: "command", command: "true" } }] },
    });
    const list = await manager.list();
    const lintFile = join(workspace, ".mermaide", "hooks", "lint.json");
    expect(list.hooks.map((hook) => [hook.id, hook.scope, hook.file, hook.trigger, hook.matcher, hook.action.type, hook.enabled, hook.readOnly, hook.index])).toEqual([
      ["hook:lint/Lint on save", "workspace", lintFile, "PostFileSave", "\\.(ts|tsx)$", "command", true, null, 0],
      ["hook:lint/Remind", "workspace", lintFile, "SessionStart", null, "agent", false, null, 1],
      ["hook:mine/Remind", "user", join(home, ".mermaide", "hooks", "mine.json"), "SessionStart", null, "agent", true, null, 0],
    ]);
    expect(list.problems.map((problem) => [basename(problem.file), problem.path])).toEqual(expect.arrayContaining([["broken.json", "/hooks/0/trigger"], ["regex.json", "/hooks/0/matcher"]]));
    expect(list.folders).toEqual({ workspace: join(workspace, ".mermaide", "hooks"), user: join(home, ".mermaide", "hooks") });
    expect(list.tools.find((tool) => tool.name === "write")?.aliases).toEqual(expect.arrayContaining(["fs_write", "fsWrite", "str_replace"]));
    expect(list.starters.map((starter) => starter.id)).toEqual(["post-edit-checks", "stop-tests", "pre-write-secrets"]);
  });

  it("creates, updates, disables, enables, and deletes hooks, each in force without a restart", async () => {
    const { workspace, home, engine, manager } = fixture();
    const created = await manager.change({ op: "create", scope: "workspace", hook: lint });
    const file = join(workspace, ".mermaide", "hooks", "lint-on-save.json");
    expect(created).toMatchObject({ file, id: "hook:lint-on-save/Lint on save" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: "v1", hooks: [lint] });
    expect(engine.hooks.map((hook) => hook.id)).toEqual(["hook:lint-on-save/Lint on save"]);

    // A second hook in the same file, and one in the user's folder.
    await manager.change({ op: "create", scope: "workspace", file: "lint-on-save", hook: remind });
    const user = await manager.change({ op: "create", scope: "user", file: "personal", hook: remind });
    expect(user.file).toBe(join(home, ".mermaide", "hooks", "personal.json"));
    expect(engine.hooks.map((hook) => hook.id).sort()).toEqual(["hook:lint-on-save/Lint on save", "hook:lint-on-save/Remind", "hook:personal/Remind"]);
    // The same name twice in one file is refused.
    await expect(manager.change({ op: "create", scope: "workspace", file: "lint-on-save", hook: remind })).rejects.toMatchObject({ kind: "conflict" });

    const updated = await manager.change({ op: "update", id: "hook:lint-on-save/Lint on save", hook: { ...lint, matcher: "\\.ts$", action: { type: "command", command: "npm run lint -- --fix" } } });
    expect(updated.id).toBe("hook:lint-on-save/Lint on save");
    expect(engine.hooks.find((hook) => hook.id === updated.id)).toMatchObject({ matcher: "\\.ts$", action: { command: "npm run lint -- --fix" } });

    await manager.change({ op: "setEnabled", id: "hook:lint-on-save/Remind", enabled: false });
    expect(JSON.parse(readFileSync(file, "utf8")).hooks[1]).toEqual({ ...remind, enabled: false });
    expect(engine.hooks.map((hook) => hook.id)).not.toContain("hook:lint-on-save/Remind");
    expect((await manager.list()).hooks.find((hook) => hook.id === "hook:lint-on-save/Remind")?.enabled).toBe(false);
    await manager.change({ op: "setEnabled", id: "hook:lint-on-save/Remind", enabled: true });
    expect(JSON.parse(readFileSync(file, "utf8")).hooks[1]).toEqual(remind);

    await manager.change({ op: "delete", id: "hook:lint-on-save/Lint on save" });
    expect(JSON.parse(readFileSync(file, "utf8")).hooks).toEqual([remind]);
    const last = await manager.change({ op: "delete", id: "hook:lint-on-save/Remind" });
    // Deleting the last hook removes the file (a hook file needs at least one).
    expect(existsSync(file)).toBe(false);
    expect(last.id).toBeNull();
    expect(engine.hooks.map((hook) => hook.id)).toEqual(["hook:personal/Remind"]);
  });

  it("checks every entry against the schema before writing, and refuses a file that changed on disk", async () => {
    const { workspace, manager } = fixture({ ".mermaide/hooks/lint.json": { version: "v1", hooks: [lint] } });
    const file = join(workspace, ".mermaide", "hooks", "lint.json");
    const before = readFileSync(file, "utf8");
    await expect(manager.change({ op: "create", scope: "workspace", hook: { ...lint, trigger: "OnSave" } })).rejects.toMatchObject({ kind: "invalid_input", message: expect.stringContaining("/trigger") });
    await expect(manager.change({ op: "create", scope: "workspace", hook: { ...lint, action: { type: "command" } } })).rejects.toMatchObject({ kind: "invalid_input" });
    await expect(manager.change({ op: "create", scope: "workspace", hook: { ...lint, matcher: "(" } })).rejects.toMatchObject({ kind: "invalid_input", message: expect.stringContaining("regular expression") });
    await expect(manager.change({ op: "update", id: "hook:lint/Lint on save", hook: { ...lint, extra: true } })).rejects.toMatchObject({ kind: "invalid_input" });
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(existsSync(join(workspace, ".mermaide", "hooks", "lint-on-save.json"))).toBe(false);
    // The list is taken, then someone edits the file: the entry at that place isn't the one listed.
    await manager.list();
    writeFileSync(file, serializeHookFile({ version: "v1", hooks: [remind] }));
    await expect(manager.change({ op: "setEnabled", id: "hook:lint/Lint on save", enabled: false })).rejects.toMatchObject({ kind: "not_found" });
    await expect(manager.change({ op: "delete", id: "hook:nope/x" })).rejects.toMatchObject({ kind: "not_found" });
  });

  it.skipIf(process.platform === "win32")("installs the starter gates from project.json into quality-gates.json, where the engine loads and fires them", async () => {
    const { workspace, engine, manager } = fixture({ ".mermaide/project.json": JSON.stringify({ version: 1, test: "echo tests ok", lint: "echo lint ok" }) });
    const listed = await manager.list();
    expect(listed.project).toMatchObject({ source: "project.json", commands: { test: "echo tests ok", lint: "echo lint ok" } });
    expect(listed.starters.map((starter) => [starter.id, starter.installed, starter.unavailable])).toEqual([
      ["post-edit-checks", [], null],
      ["stop-tests", [], null],
      ["pre-write-secrets", [], null],
    ]);
    for (const starter of listed.starters) {
      if (!starter.hook) throw new Error(`${starter.id} has no hook`);
      await manager.change({ op: "create", scope: "workspace", file: STARTER_FILE, hook: starter.hook });
    }
    const file = join(workspace, ".mermaide", "hooks", `${STARTER_FILE}.json`);
    expect(JSON.parse(readFileSync(file, "utf8")).hooks).toHaveLength(3);
    const after = await manager.list();
    expect(after.problems).toEqual([]);
    expect(after.starters.map((starter) => starter.installed)).toEqual([["workspace"], ["workspace"], ["workspace"]]);
    expect(engine.hooks.map((hook) => [hook.id, hook.trigger])).toEqual([
      ["hook:quality-gates/Check each agent edit", "PostToolUse"],
      ["hook:quality-gates/Don't finish with failing tests", "Stop"],
      ["hook:quality-gates/Block secrets and protected files", "PreToolUse"],
    ]);
    // Loaded from the file, they fire: the Stop gate passes with passing tests, the pre-write gate blocks .env.
    expect(await engine.fire({ trigger: "Stop", sessionId: "ses_test", cause: NO_HOOK_CAUSE })).toMatchObject({ fired: ["hook:quality-gates/Don't finish with failing tests"], block: null });
    const blocked = await engine.fire({ trigger: "PreToolUse", sessionId: "ses_test", cause: NO_HOOK_CAUSE, toolName: "write", toolInput: { path: ".env", content: "A=1" } });
    expect(blocked.block?.reason).toContain("protected file");
  });

  it("keeps Kiro's hooks read only while the connector reads them in place", async () => {
    const { workspace, manager } = fixture({ ".kiro/hooks/kiro.json": { version: "v1", hooks: [lint] }, ".kiro/steering/tech.md": "# Tech\n" });
    const list = await manager.list();
    const hook = list.hooks.find((entry) => entry.origin === "kiro");
    expect(hook).toMatchObject({ id: "hook:kiro/Lint on save", scope: "workspace", file: join(workspace, ".kiro", "hooks", "kiro.json"), readOnly: expect.stringContaining("Two-way sync") });
    const before = readFileSync(join(workspace, ".kiro", "hooks", "kiro.json"), "utf8");
    for (const change of [{ op: "setEnabled" as const, id: "hook:kiro/Lint on save", enabled: false }, { op: "delete" as const, id: "hook:kiro/Lint on save" }, { op: "update" as const, id: "hook:kiro/Lint on save", hook: lint }]) {
      await expect(manager.change(change)).rejects.toMatchObject({ kind: "conflict" });
    }
    expect(readFileSync(join(workspace, ".kiro", "hooks", "kiro.json"), "utf8")).toBe(before);
  });

  it("under Two-way sync, edits Kiro's hook through its .mermaide copy, and the sync copies it back", async () => {
    const { workspace, config, manager } = fixture({ ".kiro/hooks/kiro.json": { version: "v1", hooks: [lint] }, ".mermaide/connectors.yaml": "version: 1\nconnectors:\n  kiro: { mode: sync }\n" });
    await config.compile();
    const list = await manager.list();
    const hook = list.hooks.find((entry) => entry.name === "Lint on save");
    expect(hook).toMatchObject({ origin: "mermaide", file: join(workspace, ".mermaide", "hooks", "kiro.json"), readOnly: null });
    await manager.change({ op: "setEnabled", id: hook?.id ?? "", enabled: false });
    // The change pass after the write copied the `.mermaide` side to Kiro's folder.
    expect(JSON.parse(readFileSync(join(workspace, ".kiro", "hooks", "kiro.json"), "utf8")).hooks[0]).toEqual({ ...lint, enabled: false });
  });
  it("shows a hook file from a newer Mermaide read-only and never writes it; migrates a v0 file (with its backup) before writing it (R52.1)", async () => {
    const newer = { version: "v2", hooks: [remind] };
    const original = `${JSON.stringify({ hooks: [lint] }, null, 2)}\n`;
    const { workspace, manager } = fixture({ ".mermaide/hooks/future.json": newer, ".mermaide/hooks/legacy.json": original });
    const future = join(workspace, ".mermaide", "hooks", "future.json");
    const before = readFileSync(future, "utf8");
    const list = await manager.list();
    expect(list.hooks.find((hook) => hook.id === "hook:future/Remind")?.readOnly).toMatch(/newer version of Mermaide/);
    await expect(manager.change({ op: "create", scope: "workspace", file: "future", hook: lint })).rejects.toMatchObject({ kind: "conflict", message: expect.stringContaining("newer than this build of Mermaide") });
    await expect(manager.change({ op: "setEnabled", id: "hook:future/Remind", enabled: false })).rejects.toMatchObject({ kind: "conflict" });
    expect(readFileSync(future, "utf8")).toBe(before);
    expect(existsSync(`${future}.bak-v2`)).toBe(false);

    // The list's compile already migrated it; the write goes to the v1 file.
    const legacy = join(workspace, ".mermaide", "hooks", "legacy.json");
    await manager.change({ op: "create", scope: "workspace", file: "legacy", hook: remind });
    expect(JSON.parse(readFileSync(legacy, "utf8"))).toEqual({ version: "v1", hooks: [lint, remind] });
    expect(readFileSync(`${legacy}.bak-v0`, "utf8")).toBe(original);
  });
});
