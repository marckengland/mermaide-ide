// Task 4.6 (R5.5): natural-language hook creation with a scripted `cheap` model. A valid draft on
// the first try; an invalid one retried once with the schema's problems; two invalid ones
// reported; the target file before and after, with nothing written until the draft is accepted
// (and then exactly `after` is written); and the models it may use: the cheap role, local models
// only in local-only mode or for a session pinned to a local model.
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ConfigService } from "@mermaide/config";
import { defaultIds, type ModelClient } from "@mermaide/engine";
import { SessionId } from "@mermaide/protocol";
import { afterAll, describe, expect, it } from "vitest";
import { ScriptedModel, stop, text } from "../../engine/test/support/scripted.ts";
import { HOOK_DRAFT_STEP, HOOK_DRAFT_SYSTEM_PROMPT, hookDraftChain, HookDrafter, HookManager, parseDraft } from "../src/index.ts";
import { setup } from "./support.ts";

const env = await setup();
afterAll(() => rmSync(env.base, { recursive: true, force: true }));

const LINT = { name: "Lint TypeScript on save", trigger: "PostFileSave", matcher: "\\.tsx?$", action: { type: "command", command: "npm run lint", timeout: 120 } };
const ids = defaultIds(Date.now);
const LOCAL = new Set(["ollama/qwen3", "lmstudio/phi"]);
const isLocal = (id: string) => LOCAL.has(id);
const SESSION = SessionId.parse("ses_0000000000000000000000000a");

/** A drafter whose client records the chain it was built with and plays the scripted replies. */
function drafter(replies: readonly string[], options: { readonly cheap?: readonly string[]; readonly localOnly?: boolean; readonly sessionModel?: string | null } = {}) {
  const model = new ScriptedModel(replies.map((reply) => [text(reply), stop]));
  const chains: (readonly string[])[] = [];
  const instance = new HookDrafter({
    chain: ({ sessionModel }) => hookDraftChain({ sessionModel, cheap: options.cheap ?? ["deepseek/flash"], defaults: ["anthropic/sonnet"], localOnly: options.localOnly ?? false, isLocal }),
    client: (chain): ModelClient => {
      chains.push(chain);
      return model;
    },
    sessionModel: () => options.sessionModel ?? null,
    ids,
  });
  return { model, chains, drafter: instance };
}

describe("hook drafts", () => {
  it("drafts a valid hook in one call on its own step, without tools", async () => {
    const { model, chains, drafter: draft } = drafter([`\`\`\`json\n${JSON.stringify(LINT)}\n\`\`\``]);
    expect(await draft.draft({ description: "lint my TypeScript when I save" })).toEqual({ kind: "drafted", hook: LINT, attempts: 1 });
    expect(chains).toEqual([["deepseek/flash"]]);
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]).toMatchObject({ step: HOOK_DRAFT_STEP, system: HOOK_DRAFT_SYSTEM_PROMPT, tools: [], messages: [{ role: "user", content: [{ type: "text", text: "lint my TypeScript when I save" }] }] });
  });

  it("retries once with the schema's problems, and reports two invalid drafts", async () => {
    const bad = JSON.stringify({ ...LINT, trigger: "OnSave" });
    const retried = drafter([bad, JSON.stringify(LINT)]);
    expect(await retried.drafter.draft({ description: "lint on save" })).toEqual({ kind: "drafted", hook: LINT, attempts: 2 });
    const second = retried.model.requests[1];
    expect(second?.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(JSON.stringify(second?.messages[2])).toContain("/trigger must be equal to one of the allowed values");

    const twice = drafter(["not json at all", JSON.stringify({ ...LINT, matcher: "(" })]);
    const outcome = await twice.drafter.draft({ description: "lint on save" });
    expect(outcome).toMatchObject({ kind: "invalid", attempts: 2, issues: [expect.stringContaining("isn't a regular expression")] });
    expect(twice.model.requests).toHaveLength(2);
  });

  it("parses a bare object, a fenced one, one after thinking, and a one-hook file", () => {
    expect(parseDraft(`Here: ${JSON.stringify(LINT)}`)).toEqual({ ok: true, value: LINT });
    expect(parseDraft(`<think>{"no": 1}</think>${JSON.stringify(LINT)}`)).toEqual({ ok: true, value: LINT });
    expect(parseDraft(JSON.stringify({ version: "v1", hooks: [LINT] }))).toEqual({ ok: true, value: LINT });
    expect(parseDraft("nothing")).toMatchObject({ ok: false });
  });

  it("keeps drafts on local models in local-only mode and for a session pinned to a local model", async () => {
    expect(hookDraftChain({ sessionModel: null, cheap: ["deepseek/flash", "ollama/qwen3"], defaults: ["anthropic/sonnet"], localOnly: false, isLocal })).toEqual(["deepseek/flash", "ollama/qwen3"]);
    expect(hookDraftChain({ sessionModel: null, cheap: ["deepseek/flash", "ollama/qwen3"], defaults: ["anthropic/sonnet"], localOnly: true, isLocal })).toEqual(["ollama/qwen3"]);
    expect(hookDraftChain({ sessionModel: "lmstudio/phi", cheap: ["deepseek/flash"], defaults: ["anthropic/sonnet"], localOnly: false, isLocal })).toEqual(["lmstudio/phi"]);
    expect(hookDraftChain({ sessionModel: "anthropic/opus", cheap: [], defaults: ["anthropic/sonnet"], localOnly: false, isLocal })).toEqual(["anthropic/opus"]);
    expect(hookDraftChain({ sessionModel: null, cheap: ["deepseek/flash"], defaults: ["anthropic/sonnet"], localOnly: true, isLocal })).toEqual([]);

    // A session on a local model: the cheap role's cloud model isn't asked; the local one is.
    const pinned = drafter([JSON.stringify(LINT)], { cheap: ["deepseek/flash"], sessionModel: "ollama/qwen3" });
    expect(await pinned.drafter.draft({ description: "lint on save", sessionId: SESSION })).toMatchObject({ kind: "drafted" });
    expect(pinned.chains).toEqual([["ollama/qwen3"]]);
    expect(pinned.model.requests[0]?.sessionId).toBe(SESSION);
    // Local-only with no local model: unavailable, and no model is called.
    const offline = drafter([JSON.stringify(LINT)], { cheap: ["deepseek/flash"], localOnly: true });
    expect(await offline.drafter.draft({ description: "lint on save" })).toMatchObject({ kind: "unavailable" });
    expect(offline.chains).toEqual([]);
    expect(offline.model.requests).toHaveLength(0);
  });

  it("shows the target file before and after, writes nothing, and writes exactly that once accepted", async () => {
    const workspace = join(env.base, "draft-ws");
    const home = join(env.base, "draft-home");
    mkdirSync(join(home, ".mermaide"), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const config = new ConfigService({ workspace, userConfigDir: join(home, ".mermaide"), home });
    const engine = env.engine(() => config.last?.effective ?? []);
    const { drafter: draft } = drafter([JSON.stringify(LINT), JSON.stringify(LINT)]);
    const manager = new HookManager({ config, engine, drafter: draft });
    const file = join(workspace, ".mermaide", "hooks", "lint.json");

    const first = await manager.draft({ description: "lint on save", scope: "workspace", file: "lint" });
    expect(first).toMatchObject({ status: "drafted", scope: "workspace", file, fileName: "lint", before: null, hook: LINT });
    expect(existsSync(file)).toBe(false);
    if (first.status !== "drafted") throw new Error("expected a draft");
    await manager.change({ op: "create", scope: first.scope, file: first.fileName, hook: first.hook });
    expect(readFileSync(file, "utf8")).toBe(first.after);
    expect(engine.hooks.map((hook) => hook.id)).toEqual(["hook:lint/Lint TypeScript on save"]);

    // A second draft of the same name into the same file is renamed, and the diff has the file as it is.
    const second = await manager.draft({ description: "lint on save", scope: "workspace", file: "lint" });
    expect(second).toMatchObject({ status: "drafted", before: first.after, hook: { name: "Lint TypeScript on save 2" } });
    expect(readFileSync(file, "utf8")).toBe(first.after);
    if (second.status !== "drafted") throw new Error("expected a draft");
    expect(JSON.parse(second.after).hooks.map((hook: { name: string }) => hook.name)).toEqual(["Lint TypeScript on save", "Lint TypeScript on save 2"]);
  });
});
