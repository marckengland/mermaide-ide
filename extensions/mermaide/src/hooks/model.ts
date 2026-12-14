// The Hooks view's model (R5, task 4.6; design: "MCP, Pearls, Hooks, Steering: tree views"): the
// Core's hooks grouped by scope and trigger, the hook files that don't load, and the starter
// quality gates, with the actions behind the view (enable, disable, run now, delete, add a starter).
// Every write goes through the Core (`POST /mermaide/v1/hooks`), which checks the schema and
// recompiles. No VS Code APIs here, so it runs in tests against a real Core.
import { HookChangeResult, HookList, HookRunResult, type ConfigScope, type HookStarter, type HookTriggerName, type HookView } from "@mermaide/protocol";
import type { CallResult, CoreCall } from "../chat/store.ts";

type T = (message: string, ...args: (string | number)[]) => string;

export type HookNode =
  | { readonly kind: "scope"; readonly scope: ConfigScope; readonly hooks: readonly HookView[] }
  | { readonly kind: "trigger"; readonly scope: ConfigScope; readonly trigger: HookTriggerName; readonly hooks: readonly HookView[] }
  | { readonly kind: "hook"; readonly hook: HookView }
  | { readonly kind: "problems"; readonly problems: HookList["problems"] }
  | { readonly kind: "problem"; readonly problem: HookList["problems"][number] }
  | { readonly kind: "starters"; readonly starters: readonly HookStarter[] }
  | { readonly kind: "starter"; readonly starter: HookStarter };

/** Trigger order in the tree: the order hooks fire in a turn, then files, then the rest. */
const TRIGGER_ORDER: readonly HookTriggerName[] = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "PreCompact", "PostFileCreate", "PostFileSave", "PostFileDelete", "PreTaskExec", "PostTaskExec", "PreCommit", "PostCommit"];

/** What a tree item shows for a node: plain data, so it's testable; ui.ts turns it into a TreeItem. */
export interface HookItemView {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly tooltip: string;
  /** Codicon name. */
  readonly icon: string;
  /** For view/item/context `when` clauses: `mermaide.hook;enabled;command;editable` and the like. */
  readonly contextValue: string;
  readonly accessibilityLabel: string;
  readonly collapsible: boolean;
}

export const scopeLabel = (t: T, scope: ConfigScope): string => (scope === "workspace" ? t("Workspace") : t("User"));

function runLabel(t: T, hook: HookView): string | undefined {
  const run = hook.lastRun;
  if (!run) return undefined;
  switch (run.result) {
    case "passed":
      return t("last run passed");
    case "blocked":
      return t("last run blocked (exit 2)");
    case "failed":
      return run.code === null ? t("last run didn't start") : t("last run failed (exit {0})", run.code);
    case "timeout":
      return t("last run timed out");
    case "agent":
      return t("last run queued its prompt");
    default: {
      const _exhaustive: never = run.result;
      return _exhaustive;
    }
  }
}

/** The message after "Run Now": each result worded on its own, so no raw result word lands in a translation. */
export function runSummary(t: T, name: string, ran: HookRunResult): string {
  const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";
  switch (ran.result) {
    case "passed":
      return t("{0} passed in {1} ms.", name, ran.ms);
    case "blocked":
      return t("{0} exited with 2 (it would block): {1}", name, firstLine(ran.stderr));
    case "failed":
      return ran.code === null ? t("{0} didn't start: {1}", name, firstLine(ran.stderr || ran.stdout)) : t("{0} failed (exit {1}): {2}", name, ran.code, firstLine(ran.stderr || ran.stdout));
    case "timeout":
      return t("{0} timed out after {1} ms.", name, ran.ms);
    case "agent":
      return t("{0} queued its prompt for the agent.", name);
    default: {
      const _exhaustive: never = ran.result;
      return _exhaustive;
    }
  }
}

function hookIcon(hook: HookView): string {
  if (!hook.enabled) return "circle-slash";
  switch (hook.lastRun?.result) {
    case "failed":
    case "timeout":
      return "error";
    case "blocked":
      return "warning";
    case "passed":
      return "pass";
    default:
      return hook.readOnly ? "lock" : hook.action.type === "agent" ? "sparkle" : "zap";
  }
}

/** The tree item for a node. */
export function describeNode(t: T, node: HookNode): HookItemView {
  switch (node.kind) {
    case "scope": {
      const count = node.hooks.length;
      return { id: `scope:${node.scope}`, label: scopeLabel(t, node.scope), description: count === 1 ? t("1 hook") : t("{0} hooks", count), tooltip: node.scope === "workspace" ? t("Hooks for this workspace (.mermaide/hooks and connectors)") : t("Your hooks for every workspace (~/.mermaide/hooks and connectors)"), icon: node.scope === "workspace" ? "folder" : "account", contextValue: `mermaide.hookScope;${node.scope}`, accessibilityLabel: t("{0} hooks: {1}", scopeLabel(t, node.scope), count), collapsible: true };
    }
    case "trigger":
      return { id: `trigger:${node.scope}:${node.trigger}`, label: node.trigger, description: String(node.hooks.length), tooltip: t("Hooks that run on {0}", node.trigger), icon: "symbol-event", contextValue: "mermaide.hookTrigger", accessibilityLabel: t("{0}: {1} hooks", node.trigger, node.hooks.length), collapsible: true };
    case "hook": {
      const { hook } = node;
      const parts = [hook.matcher ? t("matches {0}", hook.matcher) : undefined, hook.action.type === "command" ? t("command") : t("agent prompt"), hook.enabled ? undefined : t("disabled"), hook.readOnly ? t("read-only") : undefined, hook.origin === "mermaide" ? undefined : hook.origin, runLabel(t, hook)].filter((part): part is string => part !== undefined);
      const detail = hook.action.type === "command" ? hook.action.command : hook.action.prompt;
      const tooltip = [hook.description, detail, hook.file, hook.readOnly].filter((line): line is string => typeof line === "string" && line.length > 0).join("\n\n");
      const flags = ["mermaide.hook", hook.enabled ? "enabled" : "disabled", hook.action.type, hook.readOnly ? "readonly" : "editable"].join(";");
      return { id: `hook:${hook.id}`, label: hook.name, description: parts.join(" · "), tooltip, icon: hookIcon(hook), contextValue: flags, accessibilityLabel: t("Hook {0} on {1}: {2}", hook.name, hook.trigger, parts.join(", ")), collapsible: false };
    }
    case "problems":
      return { id: "problems", label: t("Problems"), description: String(node.problems.length), tooltip: t("Hook files and entries that don't load"), icon: "warning", contextValue: "mermaide.hookProblems", accessibilityLabel: t("{0} hook problems", node.problems.length), collapsible: true };
    case "problem": {
      const { problem } = node;
      const file = problem.file.split(/[/\\]/).pop() ?? problem.file;
      return { id: `problem:${problem.file}:${problem.path}:${problem.message}`, label: problem.path ? `${file} ${problem.path}` : file, description: problem.message, tooltip: `${problem.file}\n\n${problem.message}`, icon: "error", contextValue: "mermaide.hookProblem", accessibilityLabel: t("Problem in {0}: {1}", file, problem.message), collapsible: false };
    }
    case "starters":
      return { id: "starters", label: t("Starter quality gates"), description: t("{0} of {1} added", node.starters.filter((starter) => starter.installed.length > 0).length, node.starters.length), tooltip: t("Checks you can add in one click, filled in from the project's commands"), icon: "shield", contextValue: "mermaide.hookStarters", accessibilityLabel: t("Starter quality gates"), collapsible: true };
    case "starter": {
      const { starter } = node;
      const state = starter.installed.length > 0 ? t("added ({0})", starter.installed.map((scope) => scopeLabel(t, scope)).join(", ")) : starter.hook ? t("not added") : t("unavailable");
      const addable = starter.hook !== null && starter.installed.length === 0;
      return { id: `starter:${starter.id}`, label: starter.name, description: state, tooltip: [starter.description, starter.unavailable].filter((line): line is string => typeof line === "string").join("\n\n"), icon: starter.installed.length > 0 ? "pass" : starter.hook ? "add" : "circle-slash", contextValue: addable ? "mermaide.hookStarter;addable" : "mermaide.hookStarter", accessibilityLabel: t("Starter gate {0}: {1}", starter.name, state), collapsible: false };
    }
    default: {
      const _exhaustive: never = node;
      return _exhaustive;
    }
  }
}

/** The line of a hook's entry in its file's text (0-based): the first `"name": "<its name>"`, else 0. */
export function hookLine(text: string, hook: Pick<HookView, "name">): number {
  const needle = new RegExp(`"name"\\s*:\\s*${JSON.stringify(hook.name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
  const line = text.split("\n").findIndex((candidate) => needle.test(candidate));
  return Math.max(0, line);
}

export class HooksModel {
  readonly #call: CoreCall;
  readonly #onLog: (line: string) => void;
  readonly #listeners = new Set<() => void>();
  #list: HookList | undefined;
  #error: string | undefined;
  #generation = 0;

  constructor(options: { readonly call: CoreCall; readonly onLog?: (line: string) => void }) {
    this.#call = options.call;
    this.#onLog = options.onLog ?? (() => undefined);
  }

  get list(): HookList | undefined {
    return this.#list;
  }

  /** Why the last load failed, if it did. */
  get error(): string | undefined {
    return this.#error;
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }

  async refresh(): Promise<void> {
    const mine = ++this.#generation;
    const result = await this.#call("listHooks", {});
    if (mine !== this.#generation) return;
    const parsed = result.ok ? HookList.safeParse(result.value) : undefined;
    if (parsed?.success) {
      this.#list = parsed.data;
      this.#error = undefined;
    } else {
      this.#error = result.ok ? "The Core sent an unexpected hook list." : result.error.message;
      this.#onLog(`[hooks] couldn't load the hooks: ${this.#error}`);
    }
    this.#changed();
  }

  /** The tree's top level: each scope with hooks (the workspace always), problems, and the starter gates. */
  roots(): HookNode[] {
    const list = this.#list;
    if (!list) return [];
    const scopes = (["workspace", "user"] as const).map((scope): HookNode => ({ kind: "scope", scope, hooks: list.hooks.filter((hook) => hook.scope === scope) })).filter((node) => node.kind === "scope" && (node.scope === "workspace" || node.hooks.length > 0));
    return [...scopes, ...(list.problems.length > 0 ? [{ kind: "problems" as const, problems: list.problems }] : []), { kind: "starters", starters: list.starters }];
  }

  children(node: HookNode): HookNode[] {
    switch (node.kind) {
      case "scope":
        return TRIGGER_ORDER.flatMap((trigger): HookNode[] => {
          const hooks = node.hooks.filter((hook) => hook.trigger === trigger);
          return hooks.length > 0 ? [{ kind: "trigger", scope: node.scope, trigger, hooks }] : [];
        });
      case "trigger":
        return node.hooks.map((hook) => ({ kind: "hook", hook }));
      case "problems":
        return node.problems.map((problem) => ({ kind: "problem", problem }));
      case "starters":
        return node.starters.map((starter) => ({ kind: "starter", starter }));
      case "hook":
      case "problem":
      case "starter":
        return [];
      default: {
        const _exhaustive: never = node;
        return _exhaustive;
      }
    }
  }

  hook(id: string): HookView | undefined {
    return this.#list?.hooks.find((hook) => hook.id === id);
  }

  async #change(body: unknown): Promise<CallResult> {
    const result = await this.#call("changeHooks", { body });
    if (!result.ok) {
      // The file may have changed under us: show what's there now.
      if (result.error.status === 404 || result.error.status === 409) void this.refresh();
      return result;
    }
    const parsed = HookChangeResult.safeParse(result.value);
    if (!parsed.success) return { ok: false, error: { status: 0, code: "invalid_response", message: parsed.error.message } };
    this.#list = parsed.data.list;
    this.#changed();
    return { ok: true, value: parsed.data };
  }

  setEnabled(hook: Pick<HookView, "id">, enabled: boolean): Promise<CallResult> {
    return this.#change({ op: "setEnabled", id: hook.id, enabled });
  }

  remove(hook: Pick<HookView, "id">): Promise<CallResult> {
    return this.#change({ op: "delete", id: hook.id });
  }

  /** Add a starter gate to `.mermaide/hooks/quality-gates.json` in the scope. */
  addStarter(starter: HookStarter, scope: ConfigScope): Promise<CallResult> {
    if (!starter.hook) return Promise.resolve({ ok: false, error: { status: 0, code: "unavailable", message: starter.unavailable ?? "This gate needs a project command." } });
    return this.#change({ op: "create", scope, file: "quality-gates", hook: starter.hook });
  }

  create(input: { readonly scope: ConfigScope; readonly file?: string; readonly hook: unknown }): Promise<CallResult> {
    return this.#change({ op: "create", scope: input.scope, ...(input.file ? { file: input.file } : {}), hook: input.hook });
  }

  /** Run a command hook now; the list is loaded again for its last run. */
  async run(hook: Pick<HookView, "id">): Promise<{ readonly ok: true; readonly value: HookRunResult } | Extract<CallResult, { ok: false }>> {
    const result = await this.#call("runHook", { body: { id: hook.id } });
    if (!result.ok) return result;
    const parsed = HookRunResult.safeParse(result.value);
    void this.refresh();
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: { status: 0, code: "invalid_response", message: parsed.error.message } };
  }

  dispose(): void {
    this.#listeners.clear();
  }
}
