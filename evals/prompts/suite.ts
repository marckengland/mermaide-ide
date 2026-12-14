// The prompt regression suite (task 5.8, R18.3; design: "Prompt library (R18)", Regression suite).
//
// Each task is a fixture workspace, a user prompt, and a recorded model transcript (tasks.ts). It
// runs on the real engine, permission policy, prompt library (5.2), agents, and file tools, with
// the scripted model client in place of a provider: no network, and the same result every run.
// A task records the system prompt the agent got (hash, size, modules), the tools it was offered,
// the calls it made and how the policy and the agent's scope settled them, the turn's outcome,
// the files it changed, and the spec lint's findings on the documents it wrote. `run.ts` writes
// those as `baseline.json` and diffs a run against it.
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initShellParser, PolicyEngine } from "../../core/packages/policy/src/index.ts";
import { policyToolPolicy, PromptBuilder, PromptLibrary, type ModelEvent, type Tool } from "../../core/packages/engine/src/index.ts";
import { lintSpecFolder } from "../../core/packages/specs/src/lint.ts";
import { globTool, grepTool, lsTool, readTool, writeTool, Workspace } from "../../core/packages/tools/src/index.ts";
import { harness, ScriptedModel } from "../../core/packages/engine/test/support/scripted.ts";

export const PROMPTS_DIR = path.resolve(import.meta.dirname, "..", "..", "prompts");
export const BASELINE_FILE = path.join(import.meta.dirname, "baseline.json");

export interface EvalTask {
  readonly id: string;
  readonly agent: string;
  /** The session's model: picks the prompt family (R18.2). No call reaches a provider. */
  readonly model: string;
  readonly mode?: "supervised" | "autopilot";
  /** The fixture workspace: workspace-relative path → content. */
  readonly files: Readonly<Record<string, string>>;
  readonly prompt: string;
  /** What the spec engine grants a phase's session: its one document, without a card (workspace-relative). */
  readonly grant?: readonly string[];
  /** The user's answers to permission cards, in order. A card with no answer left stays pending. */
  readonly answers?: readonly ("allow" | "deny")[];
  /** Recorded output of the shell commands the transcript runs. */
  readonly shell?: Readonly<Record<string, string>>;
  /** One list of model events per model call. */
  readonly transcript: readonly (readonly ModelEvent[])[];
  readonly expect: {
    /** The prompt family (null: the base modules). */
    readonly family: string | null;
    /** Phrases the system prompt must contain. */
    readonly prompt?: readonly string[];
    /** The tools offered, sorted. */
    readonly tools?: readonly string[];
    /** `name:status` per tool call, in order. */
    readonly calls: readonly string[];
    readonly state: string;
    /** Pending attention kinds when the turn settles, sorted. */
    readonly attention?: readonly string[];
    /** Files the task must leave containing the phrase, or absent (null). */
    readonly files?: Readonly<Record<string, string | null>>;
    /** A spec folder that must lint clean afterwards. */
    readonly spec?: string;
  };
}

export interface TaskResult {
  readonly agent: string;
  readonly model: string;
  readonly mode: string;
  readonly family: string | null;
  /** The system prompt of the first call (the workspace path replaced), and the modules it came from. */
  readonly prompt: { readonly sha256: string; readonly chars: number; readonly modules: readonly string[] };
  readonly tools: readonly string[];
  readonly modelCalls: number;
  readonly calls: readonly string[];
  readonly state: string;
  readonly attention: readonly string[];
  readonly changed: readonly string[];
  readonly spec: { readonly kind: string; readonly findings: readonly string[] } | null;
  readonly failures: readonly string[];
}

export interface Baseline {
  readonly version: 1;
  readonly summary: {
    readonly tasks: number;
    readonly passed: number;
    readonly passRate: number;
    readonly modelCalls: number;
    readonly toolCalls: number;
    /** System prompt characters sent over every call: the suite's cost proxy (no tokens are billed). */
    readonly promptChars: number;
    readonly specFindings: number;
    /** Each agent and family's system prompt hash. */
    readonly prompts: Readonly<Record<string, string>>;
  };
  readonly tasks: Readonly<Record<string, TaskResult>>;
}

const LOCAL_PROVIDERS = new Set(["ollama", "lmstudio"]);
const git = { defaultBranches: () => ["main"], currentBranch: () => "feature" };

function listFiles(root: string, dir = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) for (const [file, hash] of listFiles(root, rel)) out.set(file, hash);
    else out.set(rel, createHash("sha256").update(readFileSync(path.join(root, rel))).digest("hex"));
  }
  return out;
}

/** The shell tool with recorded output: the transcript's commands never run. */
function recordedShell(workspace: string, outputs: Readonly<Record<string, string>>): Tool {
  return {
    name: "shell",
    description: "Run a shell command in the workspace.",
    inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
    effect: "side-effect",
    timeoutMs: 5_000,
    permissions: (args) => [{ kind: "shell", target: String((args as { command?: unknown }).command ?? ""), cwd: workspace }],
    run: async (args) => {
      const command = String((args as { command?: unknown }).command ?? "");
      const output = outputs[command];
      return output === undefined ? { output: `no recording for: ${command}`, isError: true } : { output };
    },
  };
}

let shellParser: Promise<void> | undefined;

/** Runs one task in a throwaway workspace. */
export async function runTask(task: EvalTask, library: PromptLibrary): Promise<TaskResult> {
  shellParser ??= initShellParser();
  await shellParser;
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-eval-prompts-")));
  try {
    const ws = path.join(root, "ws");
    mkdirSync(ws);
    for (const [file, content] of Object.entries(task.files)) {
      mkdirSync(path.dirname(path.join(ws, file)), { recursive: true });
      writeFileSync(path.join(ws, file), content);
    }
    const before = listFiles(ws);
    const policy = PolicyEngine.createSync({ workspace: ws, userConfigDir: path.join(root, "home", ".mermaide"), home: path.join(root, "home"), git, tempDirs: [path.join(root, "scratch")] });
    const workspace = new Workspace(ws);
    const tools = [readTool({ workspace }), writeTool({ workspace }), lsTool({ workspace }), globTool({ workspace }), grepTool({ workspace }), recordedShell(ws, task.shell ?? {})];
    const familyOf = (id: string | null) => (id ? library.family({ id, local: LOCAL_PROVIDERS.has(id.slice(0, id.indexOf("/"))) }) : undefined);
    const model = new ScriptedModel(task.transcript);
    const prompt = new PromptBuilder({ library, family: familyOf });
    const h = harness({ model, prompt, tools, policy: policyToolPolicy(policy), mode: task.mode ?? "supervised" });
    const updated = h.engine.updateSession(h.sessionId, { agent: task.agent, model: task.model });
    if (!updated.ok) throw new Error(`${task.id}: ${updated.error.message}`);
    if (task.grant) h.engine.allowances.grant({ sessionId: h.sessionId, agent: task.agent, files: task.grant.map((file) => path.join(ws, file)) });
    const submitted = h.engine.turns.submit(h.sessionId, { prompt: task.prompt });
    if (!submitted.ok) throw new Error(`${task.id}: ${submitted.error.message}`);
    await h.engine.turns.whenIdle();
    const answers = [...(task.answers ?? [])];
    const pending = () => {
      const listed = h.engine.turns.listAttention({});
      return listed.ok ? listed.value.filter((card) => card.status === "pending") : [];
    };
    for (let card = pending().find((item) => item.kind === "permission"); card && answers.length > 0; card = pending().find((item) => item.kind === "permission")) {
      const answered = await h.engine.turns.answerAttention(card.id, { optionId: answers.shift() ?? "deny" });
      if (!answered.ok) throw new Error(`${task.id}: ${answered.error.message}`);
      await h.engine.turns.whenIdle();
    }
    const after = listFiles(ws);
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter((file) => before.get(file) !== after.get(file)).sort();
    const systems = model.requests.map((request) => (request.system ?? "").replaceAll(ws, "<workspace>"));
    const system = systems[0] ?? "";
    const family = familyOf(task.model) ?? null;
    const calls = h.store.toolCallsForTurn(submitted.value.id).map((row) => `${row.name}:${row.status}`);
    const state = h.store.getTurn(submitted.value.id)?.state ?? "missing";
    const attention = pending().map((card) => card.kind).sort();
    const offered = [...(model.requests[0]?.tools.map((spec) => spec.name) ?? [])].sort();
    const spec = task.expect.spec ? lintSpecFolder(path.join(ws, task.expect.spec)) : undefined;
    const failures: string[] = [];
    const check = (ok: boolean, message: string) => {
      if (!ok) failures.push(message);
    };
    const same = (a: readonly string[], b: readonly string[]) => JSON.stringify(a) === JSON.stringify(b);
    check(family === task.expect.family, `family ${String(family)}, expected ${String(task.expect.family)}`);
    check(systems.every((text) => text === system), "the system prompt changed between calls (not cache-stable)");
    const fromLibrary = library.manifest.agents[task.agent] !== undefined;
    if (fromLibrary) check(system.startsWith(library.agent(task.agent, family).text), "the system prompt doesn't start with the agent's library prompt");
    for (const phrase of task.expect.prompt ?? []) check(system.includes(phrase), `the system prompt lacks "${phrase}"`);
    if (task.expect.tools) check(same(offered, task.expect.tools), `tools offered ${offered.join(",")}, expected ${task.expect.tools.join(",")}`);
    check(same(calls, task.expect.calls), `calls ${calls.join(" ")}, expected ${task.expect.calls.join(" ")}`);
    check(state === task.expect.state, `turn ${state}, expected ${task.expect.state}`);
    check(model.remaining === 0, `${model.remaining} scripted model call(s) unused`);
    if (task.expect.attention) check(same(attention, task.expect.attention), `attention ${attention.join(",")}, expected ${task.expect.attention.join(",")}`);
    for (const [file, phrase] of Object.entries(task.expect.files ?? {})) {
      const content = after.has(file) ? readFileSync(path.join(ws, file), "utf8") : undefined;
      if (phrase === null) check(content === undefined, `${file} exists`);
      else check(content?.includes(phrase) === true, `${file} lacks "${phrase}"`);
    }
    if (spec) check(spec.findings.length === 0, `spec lint: ${spec.findings.map((finding) => finding.key).join(", ")}`);
    const modules = fromLibrary ? library.agent(task.agent, family).files : ["(inline)"];
    return {
      agent: task.agent,
      model: task.model,
      mode: task.mode ?? "supervised",
      family,
      prompt: { sha256: createHash("sha256").update(system).digest("hex").slice(0, 16), chars: system.length, modules },
      tools: offered,
      modelCalls: model.requests.length,
      calls,
      state,
      attention,
      changed,
      spec: spec ? { kind: spec.kind, findings: spec.findings.map((finding) => finding.key) } : null,
      failures,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Runs the tasks (in order) against a prompt library folder (default: the repo's `prompts/`). */
export async function runSuite(tasks: readonly EvalTask[], options: { readonly promptsDir?: string } = {}): Promise<Baseline> {
  const library = PromptLibrary.load([options.promptsDir ?? PROMPTS_DIR]);
  const results: Record<string, TaskResult> = {};
  for (const task of tasks) {
    if (results[task.id]) throw new Error(`duplicate task id ${task.id}`);
    results[task.id] = await runTask(task, library);
  }
  const all = Object.values(results);
  const passed = all.filter((result) => result.failures.length === 0).length;
  const prompts: Record<string, string> = {};
  for (const result of all) prompts[`${result.agent}/${result.family ?? "base"}`] = result.prompt.sha256;
  return {
    version: 1,
    summary: {
      tasks: all.length,
      passed,
      passRate: all.length === 0 ? 0 : Math.round((passed / all.length) * 1000) / 1000,
      modelCalls: all.reduce((sum, result) => sum + result.modelCalls, 0),
      toolCalls: all.reduce((sum, result) => sum + result.calls.length, 0),
      promptChars: all.reduce((sum, result) => sum + result.prompt.chars * result.modelCalls, 0),
      specFindings: all.reduce((sum, result) => sum + (result.spec?.findings.length ?? 0), 0),
      prompts: Object.fromEntries(Object.entries(prompts).sort(([a], [b]) => a.localeCompare(b))),
    },
    tasks: results,
  };
}

/** The baseline's file text: stable key order, one trailing newline. */
export const formatBaseline = (baseline: Baseline): string => `${JSON.stringify(baseline, null, 2)}\n`;

const show = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));

/** What changed from `before` to `after`, one line each; empty when nothing did. */
export function diffBaselines(before: Baseline, after: Baseline): string[] {
  const lines: string[] = [];
  const summaryKeys = new Set([...Object.keys(before.summary), ...Object.keys(after.summary)]);
  for (const key of summaryKeys) {
    if (key === "prompts") continue;
    const a = (before.summary as unknown as Record<string, unknown>)[key];
    const b = (after.summary as unknown as Record<string, unknown>)[key];
    if (show(a) !== show(b)) lines.push(`summary.${key}: ${show(a)} → ${show(b)}`);
  }
  const promptKeys = [...new Set([...Object.keys(before.summary.prompts), ...Object.keys(after.summary.prompts)])].sort();
  for (const key of promptKeys) {
    const a = before.summary.prompts[key];
    const b = after.summary.prompts[key];
    if (a !== b) lines.push(`prompt ${key}: ${a ?? "(none)"} → ${b ?? "(none)"}`);
  }
  const ids = [...new Set([...Object.keys(before.tasks), ...Object.keys(after.tasks)])];
  for (const id of ids) {
    const a = before.tasks[id];
    const b = after.tasks[id];
    if (!a) lines.push(`+ ${id}: new task (${b?.failures.length === 0 ? "pass" : "FAIL"})`);
    else if (!b) lines.push(`- ${id}: removed`);
    else
      for (const key of Object.keys({ ...a, ...b }) as (keyof TaskResult)[]) {
        if (key === "prompt") {
          if (a.prompt.sha256 !== b.prompt.sha256) lines.push(`  ${id}: prompt ${a.prompt.sha256} (${a.prompt.chars} chars) → ${b.prompt.sha256} (${b.prompt.chars} chars)`);
          if (show(a.prompt.modules) !== show(b.prompt.modules)) lines.push(`  ${id}: prompt modules ${show(a.prompt.modules)} → ${show(b.prompt.modules)}`);
        } else if (show(a[key]) !== show(b[key])) lines.push(`  ${id}: ${key} ${show(a[key])} → ${show(b[key])}`);
      }
  }
  return lines;
}
