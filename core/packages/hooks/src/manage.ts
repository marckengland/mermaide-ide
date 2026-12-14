// The Hooks view's Core side (R5.5, R5.7, R5.8; design: "Creating hooks"): behind
// `GET /mermaide/v1/hooks`, `POST /mermaide/v1/hooks` (create, update, enable or disable, delete),
// `POST /mermaide/v1/hooks/draft`, and `POST /mermaide/v1/hooks/run`.
//
// - Listing: every usable entry of the winning hook items (disabled ones too), from the config
//   compiler, with each hook's last run from the engine, the hook files that don't load, and the
//   starter gates filled in from the project's commands.
// - Writing: only `.mermaide/hooks/*.json` in the workspace (`<ws>/.mermaide`) or the user's
//   folder (`~/.mermaide`). A connector's file read in place (Kiro in Read in place, `~/.kiro`,
//   converted `.kiro.hook` files) is read-only here; under Two-way sync, Kiro's `.kiro/hooks/*.json`
//   are listed as their `.mermaide` copies, which can be edited, and the next sync pass copies the
//   change back. The file is read fresh, the change applied, the whole file checked against
//   `schemas/v1/hooks.schema.json`, and written atomically; then the config recompiles, so the
//   hooks engine has the change without a restart.
// - Drafts: the file before and after adding the drafted entry, computed exactly as `create`
//   would write it, so the IDE's diff is what gets written.
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { ConfigRequestError, KIRO_TOOL_ALIASES, MERMAIDE_TOOLS, prepareConfigWrite, schemaIssues, toolNames, writeAtomic, type ConfigScope, type ConfigService, type ConfigSnapshot } from "@mermaide/config";
import { HookChangeResult, HookDraft, HookList, HookRunResult, type HookChangeRequest, type HookDraftRequest, type SessionId } from "@mermaide/protocol";
import type { HookEntryInfo, HookProblem } from "./definitions.ts";
import type { HookDrafter } from "./draft.ts";
import type { HookEngine, HookRunNow, HookRunRecord } from "./engine.ts";
import { describeIssues, hookEntryIssues, type HookEntryJson } from "./entry.ts";
import { projectCommands, type ProjectCommands } from "./project.ts";
import { STARTER_FILE, starterGates, type StarterGate } from "./starters.ts";

export interface HookListing extends HookEntryInfo {
  readonly readOnly: string | null;
  readonly lastRun: HookRunRecord | null;
}

export interface HookListResult {
  readonly hooks: readonly HookListing[];
  readonly problems: readonly HookProblem[];
  readonly folders: Readonly<Record<ConfigScope, string>>;
  readonly starters: readonly (StarterGate & { readonly installed: readonly ConfigScope[] })[];
  readonly project: ProjectCommands;
  readonly tools: readonly { readonly name: string; readonly aliases: readonly string[] }[];
}

export type HookChange =
  | { readonly op: "create"; readonly scope: ConfigScope; readonly file?: string | undefined; readonly hook: unknown }
  | { readonly op: "update"; readonly id: string; readonly hook: unknown }
  | { readonly op: "setEnabled"; readonly id: string; readonly enabled: boolean }
  | { readonly op: "delete"; readonly id: string };

export type HookDraftResult =
  | { readonly status: "drafted"; readonly hook: HookEntryJson; readonly scope: ConfigScope; readonly file: string; readonly fileName: string; readonly before: string | null; readonly after: string; readonly attempts: number }
  | { readonly status: "invalid"; readonly issues: readonly string[]; readonly attempts: number; readonly raw: string };

export interface HookManagerOptions {
  readonly config: Pick<ConfigService, "compile" | "roots" | "workspace">;
  readonly engine: HookEngine;
  readonly drafter?: HookDrafter;
  readonly log?: (message: string, data: Readonly<Record<string, unknown>>) => void;
}

/** A hook file as it's written: two-space JSON and a final newline. */
export const serializeHookFile = (document: unknown): string => `${JSON.stringify(document, null, 2)}\n`;

/** A file name for a hook's name: lower case, dashes, at most 64 characters. */
export function hookFileName(name: string): string {
  const slug = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return slug || "hooks";
}

const HOOK_FILE_PROBLEM = /[/\\]hooks[/\\][^/\\]+\.(json|kiro\.hook)$/;

type HookDocument = { version: "v1"; hooks: unknown[] };

export class HookManager {
  readonly #options: HookManagerOptions;

  constructor(options: HookManagerOptions) {
    this.#options = options;
  }

  #folder(scope: ConfigScope): string {
    return path.join(this.#options.config.roots[scope], "hooks");
  }

  async list(): Promise<HookListResult> {
    return this.#listFrom(await this.#options.config.compile());
  }

  #listFrom(snapshot: ConfigSnapshot): HookListResult {
    const engine = this.#options.engine;
    const hooks = engine.entries.map((entry): HookListing => ({ ...entry, readOnly: this.#readOnly(entry, snapshot), lastRun: engine.lastRun(entry.id) ?? null }));
    const seen = new Set<string>();
    const problems = [...snapshot.problems.filter((problem) => HOOK_FILE_PROBLEM.test(problem.file)).map(({ file, path: pointer, message }) => ({ file, path: pointer, message })), ...engine.problems].filter((problem) => {
      const key = `${problem.file}\u0000${problem.path}\u0000${problem.message}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const project = projectCommands(this.#options.config.workspace);
    const starters = starterGates(project).map((gate) => ({
      ...gate,
      installed: (["workspace", "user"] as const).filter((scope) => hooks.some((hook) => hook.file === path.join(this.#folder(scope), `${STARTER_FILE}.json`) && hook.name === gate.name)),
    }));
    return {
      hooks,
      problems,
      folders: { workspace: this.#folder("workspace"), user: this.#folder("user") },
      starters,
      project,
      tools: MERMAIDE_TOOLS.map((name) => ({ name, aliases: toolNames(name, [KIRO_TOOL_ALIASES]).filter((alias) => alias !== name) })),
    };
  }

  /** Why an entry can't be changed here, or null when it can (see the file comment). */
  #readOnly(entry: HookEntryInfo, snapshot: ConfigSnapshot): string | null {
    if (entry.origin === "mermaide") {
      if (path.dirname(entry.file) !== this.#folder(entry.scope)) return "This file isn't in a .mermaide/hooks folder.";
      return snapshot.files.some((file) => file.path === entry.file && file.readOnly) ? "This file is from a newer version of Mermaide, so it's read-only here. Update Mermaide to change it." : null;
    }
    if (entry.file.endsWith(".kiro.hook")) return `Kiro IDE hook files are converted when they're read, so they can't be changed here. Edit it in Kiro, or use Import once on the ${entry.origin} connector to copy it into .mermaide.`;
    const state = snapshot.connectors.find((candidate) => candidate.id === entry.origin && candidate.scope === entry.scope);
    const mode = state?.active ?? "read";
    if (entry.scope === "user") return `The ${entry.origin} connector reads your user folder in place (Two-way sync covers the workspace only). Edit the file itself, or use Import once.`;
    return `The ${entry.origin} connector reads this file in place (${mode === "sync" ? "Two-way sync" : "Read in place"}). Turn on Two-way sync for it in Config Connectors to edit it here, or edit the file itself.`;
  }

  #find(id: string, snapshot: ConfigSnapshot): HookEntryInfo {
    const entry = this.#options.engine.entries.find((candidate) => candidate.id === id);
    if (!entry) throw new ConfigRequestError("not_found", `No hook ${id}; it may have been changed or removed. Refresh the list.`);
    const readOnly = this.#readOnly(entry, snapshot);
    if (readOnly !== null) throw new ConfigRequestError("conflict", readOnly);
    return entry;
  }

  /** The hook file as it is on disk: parsed and checked, or a conflict. */
  #read(file: string): HookDocument | null {
    if (!existsSync(file)) return null;
    // A hook file from a newer Mermaide is never changed here; an older one is migrated (with its backup) first (R52.1).
    const writable = prepareConfigWrite({ file, schema: "hooks" });
    if (!writable.ok) throw new ConfigRequestError("conflict", writable.message);
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      throw new ConfigRequestError("conflict", `${file} doesn't parse, so it isn't changed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const issues = schemaIssues("hooks", data);
    if (issues.length > 0 || typeof data !== "object" || data === null || !("hooks" in data) || !Array.isArray(data.hooks)) {
      throw new ConfigRequestError("conflict", `${file} doesn't match the hooks schema, so it isn't changed: ${issues.map((issue) => `${issue.path || "file"} ${issue.message}`).join("; ")}`);
    }
    return { ...data, version: "v1", hooks: [...data.hooks] };
  }

  #checkEntry(hook: unknown): HookEntryJson {
    const issues = hookEntryIssues(hook);
    if (issues.length > 0) throw new ConfigRequestError("invalid_input", `The hook doesn't match the v1 hooks schema: ${describeIssues(issues)}`);
    return hook as HookEntryJson;
  }

  /** The entry at `index` of the file, if it's still the one named `name` (the file may have changed since the list). */
  #at(document: HookDocument, entry: HookEntryInfo): void {
    const current: unknown = document.hooks[entry.index];
    if (typeof current !== "object" || current === null || !("name" in current) || current.name !== entry.name) throw new ConfigRequestError("conflict", `${entry.file} changed on disk; refresh the list and try again.`);
  }

  #write(file: string, document: HookDocument | null): void {
    if (document === null || document.hooks.length === 0) {
      rmSync(file, { force: true });
      return;
    }
    const issues = schemaIssues("hooks", document);
    if (issues.length > 0) throw new ConfigRequestError("invalid_input", `The file wouldn't match the hooks schema: ${issues.map((issue) => `${issue.path || "file"} ${issue.message}`).join("; ")}`);
    writeAtomic(file, serializeHookFile(document));
  }

  /** Where `create` puts an entry, and the file after adding it (a name already in the file is refused). */
  #plan(scope: ConfigScope, fileName: string | undefined, hook: HookEntryJson): { readonly file: string; readonly fileName: string; readonly before: string | null; readonly document: HookDocument } {
    const name = (fileName ?? hookFileName(hook.name)).replace(/\.json$/, "");
    const file = path.join(this.#folder(scope), `${name}.json`);
    const current = this.#read(file);
    if (current?.hooks.some((entry) => typeof entry === "object" && entry !== null && "name" in entry && entry.name === hook.name)) throw new ConfigRequestError("conflict", `${file} already has a hook named "${hook.name}".`);
    return { file, fileName: name, before: current === null ? null : readFileSync(file, "utf8"), document: current === null ? { version: "v1", hooks: [hook] } : { ...current, hooks: [...current.hooks, hook] } };
  }

  async change(request: HookChange): Promise<{ readonly list: HookListResult; readonly file: string; readonly id: string | null }> {
    const snapshot = await this.#options.config.compile();
    let file: string;
    let name: string | null;
    switch (request.op) {
      case "create": {
        const hook = this.#checkEntry(request.hook);
        const plan = this.#plan(request.scope, request.file, hook);
        this.#write(plan.file, plan.document);
        file = plan.file;
        name = hook.name;
        break;
      }
      case "update": {
        const entry = this.#find(request.id, snapshot);
        const hook = this.#checkEntry(request.hook);
        const document = this.#read(entry.file);
        if (!document) throw new ConfigRequestError("not_found", `${entry.file} is gone; refresh the list.`);
        this.#at(document, entry);
        if (hook.name !== entry.name && document.hooks.some((other, index) => index !== entry.index && typeof other === "object" && other !== null && "name" in other && other.name === hook.name)) throw new ConfigRequestError("conflict", `${entry.file} already has a hook named "${hook.name}".`);
        document.hooks[entry.index] = hook;
        this.#write(entry.file, document);
        file = entry.file;
        name = hook.name;
        break;
      }
      case "setEnabled": {
        const entry = this.#find(request.id, snapshot);
        const document = this.#read(entry.file);
        if (!document) throw new ConfigRequestError("not_found", `${entry.file} is gone; refresh the list.`);
        this.#at(document, entry);
        const { enabled: _enabled, ...rest } = document.hooks[entry.index] as Record<string, unknown>;
        // Enabled is the default, so it's written only when it's off.
        document.hooks[entry.index] = request.enabled ? rest : { ...rest, enabled: false };
        this.#write(entry.file, document);
        file = entry.file;
        name = entry.name;
        break;
      }
      case "delete": {
        const entry = this.#find(request.id, snapshot);
        const document = this.#read(entry.file);
        if (!document) throw new ConfigRequestError("not_found", `${entry.file} is gone; refresh the list.`);
        this.#at(document, entry);
        document.hooks.splice(entry.index, 1);
        this.#write(entry.file, document);
        file = entry.file;
        name = null;
        break;
      }
      default: {
        const _exhaustive: never = request;
        return _exhaustive;
      }
    }
    this.#options.log?.("a hook file was changed from the Hooks view", { op: request.op, file });
    const list = this.#listFrom(await this.#options.config.compile());
    const id = name === null ? null : (list.hooks.find((hook) => hook.file === file && hook.name === name)?.id ?? `hook:${path.basename(file, ".json")}/${name}`);
    return { list, file, id };
  }

  /** Draft an entry from a description and show where it would go; nothing is written. */
  async draft(input: { readonly description: string; readonly scope: ConfigScope; readonly file?: string | undefined; readonly sessionId?: SessionId | undefined; readonly signal?: AbortSignal }): Promise<HookDraftResult> {
    const drafter = this.#options.drafter;
    if (!drafter) throw Object.assign(new Error("This Core can't draft hooks: it has no model for it."), { kind: "unavailable" });
    const outcome = await drafter.draft({ description: input.description, ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.signal ? { signal: input.signal } : {}) });
    switch (outcome.kind) {
      case "unavailable":
        throw Object.assign(new Error(outcome.reason), { kind: "unavailable" });
      case "invalid":
        return { status: "invalid", issues: outcome.issues, attempts: outcome.attempts, raw: outcome.raw };
      case "drafted": {
        await this.#options.config.compile();
        const hook = this.#unusedName(input.scope, input.file, outcome.hook);
        const plan = this.#plan(input.scope, input.file, hook);
        return { status: "drafted", hook, scope: input.scope, file: plan.file, fileName: plan.fileName, before: plan.before, after: serializeHookFile(plan.document), attempts: outcome.attempts };
      }
      default: {
        const _exhaustive: never = outcome;
        return _exhaustive;
      }
    }
  }

  /** The drafted entry, renamed "<name> 2", "<name> 3", … when its file already has that name. */
  #unusedName(scope: ConfigScope, fileName: string | undefined, hook: HookEntryJson): HookEntryJson {
    const file = path.join(this.#folder(scope), `${(fileName ?? hookFileName(hook.name)).replace(/\.json$/, "")}.json`);
    const names = new Set((this.#read(file)?.hooks ?? []).map((entry) => (typeof entry === "object" && entry !== null && "name" in entry ? entry.name : undefined)));
    if (!names.has(hook.name)) return hook;
    let n = 2;
    while (names.has(`${hook.name} ${n}`)) n++;
    return { ...hook, name: `${hook.name} ${n}` };
  }

  /** "Run now" for one enabled command hook. */
  async run(id: string): Promise<HookRunNow> {
    await this.#options.config.compile();
    const entry = this.#options.engine.entries.find((candidate) => candidate.id === id);
    if (!entry) throw new ConfigRequestError("not_found", `No hook ${id}; refresh the list.`);
    if (!entry.enabled) throw new ConfigRequestError("conflict", `"${entry.name}" is disabled. Enable it to run it.`);
    if (entry.action.type !== "command") throw new ConfigRequestError("invalid_input", `"${entry.name}" is an agent hook: its prompt goes to a session's next model call, so it runs on its trigger, not by hand.`);
    const ran = await this.#options.engine.runNow(id, AbortSignal.timeout(((entry.action.timeout ?? 60) + 5) * 1000));
    if (!ran) throw new ConfigRequestError("not_found", `No hook ${id}; refresh the list.`);
    return ran;
  }
}

/** The server's `hookAdmin` port over a manager, in the protocol's shapes (checked on the way out). */
export function hookAdminPort(manager: HookManager) {
  return {
    list: async () => HookList.parse(await manager.list()),
    change: async (request: HookChangeRequest) => {
      const result = await manager.change(request);
      return HookChangeResult.parse(result);
    },
    draft: async (request: HookDraftRequest) => HookDraft.parse(await manager.draft(request)),
    run: async (request: { readonly id: string }) => HookRunResult.parse(await manager.run(request.id)),
  };
}
