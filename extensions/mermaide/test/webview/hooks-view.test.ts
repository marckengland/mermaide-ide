// Task 4.6 below the UI, against a real Core: the Hooks view's model (hooks by scope and trigger
// with their status, a Kiro hook read in place shown read-only, problems, and the starter gates
// filled in from the workspace's `.mermaide/project.json`), its actions (add a starter, disable,
// enable, run now, delete), and "Create Hook from Description" end to end with the fake model as
// the `cheap` role: an invalid draft retried once, the target file shown before and after while
// nothing is written, a rejected draft leaving the file alone, an accepted one written exactly as
// shown, telemetry usage tagged `cheap`, and local models only in local-only mode and for a
// session pinned to a local model.
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hookEntryIssues } from "@mermaide/hooks";
import { HookDraft, Session, SessionId, UsageReport } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { createHookFromDescription, type HookDraftPorts } from "../../src/hooks/draft.ts";
import { describeNode, HooksModel, runSummary, type HookNode } from "../../src/hooks/model.ts";
import { approvePendingConfig, startCore, type Cleanup, type LiveCore } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** English l10n: `{0}`… replaced, as vscode.l10n.t does with no bundle. */
const t = (message: string, ...args: (string | number)[]) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));

const PROJECT = JSON.stringify({ version: 1, test: "echo tests ok", typecheck: "echo types ok", lint: "echo lint ok" });
const KIRO_HOOK = JSON.stringify({ version: "v1", hooks: [{ name: "Kiro lint", trigger: "PostFileSave", matcher: "\\.ts$", action: { type: "command", command: "true" } }] });
const LINT = { name: "Lint TypeScript on save", trigger: "PostFileSave", matcher: "\\.tsx?$", action: { type: "command", command: "npm run lint" } };

/** `fake/cheap-1` (cloud) and `near/tiny` (a local provider) are the cheap role; both are the fake server. */
const MODELS = (api: string) => `version: 1
providers:
  fake: { name: Fake, sdk: openai-compatible, api: "${api}", env: [FAKE_API_KEY] }
  near: { name: Near, sdk: openai-compatible, api: "${api}", env: [FAKE_API_KEY], local: true }
models:
  fake/model-1: { price: { input: 2, output: 8 } }
  fake/cheap-1: { price: { input: 0.1, output: 0.4 } }
  near/tiny: { price: { input: 0, output: 0 } }
roles:
  default: [fake/model-1]
  cheap: [fake/cheap-1, near/tiny]
`;

const modelOf = (body: unknown): unknown => (typeof body === "object" && body !== null && "model" in body ? body.model : undefined);

/** A home folder of its own, so the user's real ~/.mermaide and ~/.kiro hooks stay out of the Core. */
function home(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-home-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { HOME: dir };
}
const hookFolder = (core: LiveCore) => join(realpathSync.native(core.workspace), ".mermaide", "hooks");

function hooksOf(core: LiveCore): HooksModel {
  const model = new HooksModel({ call: (route, request) => core.bridge.call(route, request) });
  cleanups.push(() => model.dispose());
  return model;
}

/** Every node of the tree, depth first, with its depth. */
function walk(model: HooksModel): { readonly node: HookNode; readonly depth: number }[] {
  const out: { node: HookNode; depth: number }[] = [];
  const visit = (node: HookNode, depth: number) => {
    out.push({ node, depth });
    for (const child of model.children(node)) visit(child, depth + 1);
  };
  for (const root of model.roots()) visit(root, 0);
  return out;
}
const labels = (model: HooksModel) => walk(model).map(({ node, depth }) => `${"  ".repeat(depth)}${describeNode(t, node).label}`);
const itemFor = (model: HooksModel, name: string) => {
  const found = walk(model).find(({ node }) => node.kind === "hook" && node.hook.name === name);
  return found ? describeNode(t, found.node) : undefined;
};

/** The dialogs of "Create Hook from Description", scripted; `review` records what it was shown. */
function ports(core: LiveCore, model: HooksModel, options: { readonly accept: boolean; readonly session?: string | null }) {
  const shown: { draft: Extract<HookDraft, { status: "drafted" }>; existed: boolean; onDisk: string | null }[] = [];
  const value: HookDraftPorts = {
    call: (route, request) => core.bridge.call(route, request),
    model,
    describe: async () => "run the linter when I save a TypeScript file",
    pickScope: async () => "workspace",
    review: async (draft) => {
      const existed = existsSync(draft.file);
      shown.push({ draft, existed, onDisk: existed ? readFileSync(draft.file, "utf8") : null });
      return options.accept;
    },
    session: () => (options.session ? SessionId.parse(options.session) : null),
    progress: (_title, work) => work(),
  };
  return { ports: value, shown };
}

describe("the Hooks view", () => {
  it("shows hooks by scope and trigger with their status, and adds, disables, runs, and deletes them", async () => {
    const core = await startCore(cleanups, { replies: [], env: home(), files: { ".mermaide/project.json": PROJECT, ".kiro/hooks/kiro.json": KIRO_HOOK, ".mermaide/hooks/broken.json": JSON.stringify({ version: "v1", hooks: [{ name: "x", trigger: "OnSave", action: { type: "command", command: "true" } }] }) } });
    const model = hooksOf(core);
    await model.refresh();
    expect(model.error).toBeUndefined();
    expect(labels(model)).toEqual(["Workspace", "  PostFileSave", "    Kiro lint", "Problems", "  broken.json /hooks/0/trigger", "Starter quality gates", "  Check each agent edit", "  Don't finish with failing tests", "  Block secrets and protected files"]);
    // Kiro's hook is read in place: no enable, disable, or delete in its context value.
    expect(itemFor(model, "Kiro lint")).toMatchObject({ contextValue: "mermaide.hook;enabled;command;readonly", icon: "lock", description: expect.stringContaining("read-only") });

    // The three starter gates, filled in from project.json, added in one click each.
    const starters = model.list?.starters ?? [];
    expect(starters.map((starter) => [starter.id, starter.hook?.trigger, starter.installed])).toEqual([
      ["post-edit-checks", "PostToolUse", []],
      ["stop-tests", "Stop", []],
      ["pre-write-secrets", "PreToolUse", []],
    ]);
    expect(model.list?.project).toMatchObject({ source: "project.json", commands: { test: "echo tests ok", typecheck: "echo types ok", lint: "echo lint ok" } });
    for (const starter of starters) {
      expect(await model.addStarter(starter, "workspace")).toMatchObject({ ok: true });
      await approvePendingConfig(core);
      await model.refresh();
    }
    const gates = join(hookFolder(core), "quality-gates.json");
    const written: { readonly version: string; readonly hooks: readonly unknown[] } = JSON.parse(readFileSync(gates, "utf8"));
    expect(written).toMatchObject({ version: "v1", hooks: [{ trigger: "PostToolUse" }, { trigger: "Stop" }, { trigger: "PreToolUse" }] });
    for (const hook of written.hooks) expect(hookEntryIssues(hook)).toEqual([]);
    expect(model.list?.starters.map((starter) => starter.installed)).toEqual([["workspace"], ["workspace"], ["workspace"]]);
    expect(describeNode(t, { kind: "starters", starters: model.list?.starters ?? [] }).description).toBe("3 of 3 added");
    // Grouped by trigger in the order they fire in a turn.
    expect(labels(model).slice(0, 8)).toEqual(["Workspace", "  PreToolUse", "    Block secrets and protected files", "  PostToolUse", "    Check each agent edit", "  Stop", "    Don't finish with failing tests", "  PostFileSave"]);

    // Disable, enable, run now (its last run shows), and delete.
    const gate = model.list?.hooks.find((hook) => hook.name === "Don't finish with failing tests");
    if (!gate) throw new Error("the Stop gate isn't listed");
    expect(await model.setEnabled(gate, false)).toMatchObject({ ok: true });
    await approvePendingConfig(core);
    await model.refresh();
    expect(itemFor(model, gate.name)).toMatchObject({ contextValue: "mermaide.hook;disabled;command;editable", icon: "circle-slash" });
    expect(JSON.parse(readFileSync(gates, "utf8")).hooks[1].enabled).toBe(false);
    expect(await model.run(gate)).toMatchObject({ ok: false, error: { status: 409 } });
    expect(await model.setEnabled(gate, true)).toMatchObject({ ok: true });
    await approvePendingConfig(core);
    await model.refresh();
    const ran = await model.run(gate);
    expect(ran).toMatchObject({ ok: true, value: { result: "passed", code: 0, trigger: "Stop" } });
    if (ran.ok) expect(runSummary(t, gate.name, ran.value)).toBe(`${gate.name} passed in ${ran.value.ms} ms.`);
    await model.refresh();
    expect(itemFor(model, gate.name)).toMatchObject({ icon: "pass", description: expect.stringContaining("last run passed") });
    expect(await model.remove(gate)).toMatchObject({ ok: true });
    await approvePendingConfig(core);
    await model.refresh();
    expect(model.list?.hooks.map((hook) => hook.name)).not.toContain(gate.name);
    expect(model.list?.starters.find((starter) => starter.id === "stop-tests")?.installed).toEqual([]);
    // The Kiro hook can't be changed from here.
    const kiro = model.list?.hooks.find((hook) => hook.origin === "kiro");
    if (!kiro) throw new Error("the Kiro hook isn't listed");
    expect(await model.setEnabled(kiro, false)).toMatchObject({ ok: false, error: { status: 409 } });
  });

  it("words each Run Now result without a raw result word", () => {
    const base = { id: "hook:x/X", at: "2026-09-26T10:00:00.000Z", ms: 12, trigger: "Stop" as const, stdout: "", stderr: "tests failed\nmore" };
    expect(runSummary(t, "X", { ...base, result: "blocked", code: 2 })).toBe("X exited with 2 (it would block): tests failed");
    expect(runSummary(t, "X", { ...base, result: "failed", code: 1 })).toBe("X failed (exit 1): tests failed");
    expect(runSummary(t, "X", { ...base, result: "failed", code: null })).toBe("X didn't start: tests failed");
    expect(runSummary(t, "X", { ...base, result: "timeout", code: null })).toBe("X timed out after 12 ms.");
    expect(runSummary(t, "X", { ...base, result: "agent", code: null })).toBe("X queued its prompt for the agent.");
  });

  it("drafts a hook from a description with the cheap role, shows it as a diff, and writes it only when accepted", async () => {
    const bad = JSON.stringify({ ...LINT, trigger: "OnSave" });
    const core = await startCore(cleanups, { replies: [{ pieces: [bad] }, { pieces: [JSON.stringify(LINT)] }, { pieces: [JSON.stringify(LINT)] }], models: MODELS, env: home() });
    const model = hooksOf(core);
    await model.refresh();

    // Rejected: the diff was shown, and nothing was written.
    const rejected = ports(core, model, { accept: false });
    const first = await createHookFromDescription(rejected.ports, t);
    const file = join(hookFolder(core), "lint-typescript-on-save.json");
    expect(first).toEqual({ kind: "rejected", file });
    expect(rejected.shown).toHaveLength(1);
    expect(rejected.shown[0]).toMatchObject({ existed: false, draft: { status: "drafted", hook: LINT, attempts: 2, before: null, file } });
    expect(existsSync(file)).toBe(false);
    // The retry told the model what was wrong; both calls went to the cheap role's first model.
    expect(JSON.stringify(core.bodies[1])).toContain("/trigger must be equal to one of the allowed values");
    expect(core.bodies.map(modelOf)).toEqual(["cheap-1", "cheap-1"]);

    // Accepted: the file is written exactly as the diff showed it, and the hooks engine has it.
    const accepted = ports(core, model, { accept: true });
    const second = await createHookFromDescription(accepted.ports, t);
    await approvePendingConfig(core);
    await model.refresh();
    expect(second).toEqual({ kind: "created", id: "hook:lint-typescript-on-save/Lint TypeScript on save", file });
    expect(accepted.shown[0]?.existed).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(accepted.shown[0]?.draft.after);
    expect(model.list?.hooks.map((hook) => hook.id)).toEqual(["hook:lint-typescript-on-save/Lint TypeScript on save"]);

    // The drafts' usage is the cheap role's, apart from user turns.
    const usage = await core.bridge.call("getUsage", { query: { group: "role" } });
    const rows = usage.ok ? UsageReport.parse(usage.value).rows : [];
    expect(rows.map((row) => [row.key, row.calls])).toEqual([["cheap", 3]]);
  });

  it("keeps drafts on local models in local-only mode and for a session pinned to a local model", async () => {
    const offline = await startCore(cleanups, { replies: [{ pieces: [JSON.stringify(LINT)] }], models: MODELS, env: { ...home(), MERMAIDE_LOCAL_ONLY: "1" } });
    const drafted = await createHookFromDescription(ports(offline, hooksOf(offline), { accept: false }).ports, t);
    expect(drafted).toMatchObject({ kind: "rejected" });
    expect(offline.bodies.map(modelOf)).toEqual(["tiny"]);

    const core = await startCore(cleanups, { replies: [{ pieces: [JSON.stringify(LINT)] }], models: MODELS, env: home() });
    const created = await core.bridge.call("createSession", { body: { model: "near/tiny" } });
    const session = created.ok ? Session.parse(created.value) : undefined;
    if (!session) throw new Error("no session");
    const pinned = await createHookFromDescription(ports(core, hooksOf(core), { accept: false, session: session.id }).ports, t);
    expect(pinned).toMatchObject({ kind: "rejected" });
    expect(core.bodies.map(modelOf)).toEqual(["tiny"]);
  });
});
