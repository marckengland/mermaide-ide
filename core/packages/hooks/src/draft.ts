// Natural-language hook creation (R5.5; design: "Creating hooks"). The user describes an
// automation; a `cheap`-role call drafts one v1 hook entry as JSON; the draft is checked against
// the hooks schema (and its matcher compiled), and when it fails, the model gets the problems and
// one more try. Nothing is written here: the IDE shows the draft as a diff of the target file and
// writes it through `POST /mermaide/v1/hooks` only when the user accepts.
//
// Which models may draft follows the loop check's rules (task 3.4): the `cheap` role, except that
// local-only mode and a session pinned to a local model keep the call on local models; without a
// usable `cheap` model it falls back to the session's model (else the default role), filtered the
// same way. Drafting calls use their own step (`HOOK_DRAFT_STEP`) and the `cheap` role in
// telemetry, so their usage is told apart from user turns.
import { MERMAIDE_TOOLS } from "@mermaide/config";
import type { ModelClient, ModelRequest } from "@mermaide/engine";
import type { SessionId, TurnId } from "@mermaide/protocol";
import { HOOK_TRIGGERS } from "./definitions.ts";
import { describeIssues, hookEntryIssues, type EntryIssue, type HookEntryJson } from "./entry.ts";

/** Hook-drafting calls use step -3 (titles 0, loop checks -1 and -2; turn steps start at 1). */
export const HOOK_DRAFT_STEP = -3;
/** One try, then one more with the schema problems. */
export const HOOK_DRAFT_ATTEMPTS = 2;
/** How long one drafting call may take. */
export const HOOK_DRAFT_TIMEOUT_MS = 45_000;
/** Longest description sent to the model. */
export const HOOK_DRAFT_MAX_CHARS = 4_000;

/** Which models may draft: see the file comment. An empty chain means drafting is unavailable. */
export function hookDraftChain(input: { readonly sessionModel: string | null; readonly cheap: readonly string[]; readonly defaults: readonly string[]; readonly localOnly: boolean; readonly isLocal: (id: string) => boolean }): string[] {
  const keepLocal = input.localOnly || (input.sessionModel !== null && input.isLocal(input.sessionModel));
  const allowed = (ids: readonly string[]) => (keepLocal ? ids.filter(input.isLocal) : [...ids]);
  const cheap = allowed(input.cheap);
  return cheap.length > 0 ? cheap : allowed(input.sessionModel === null ? input.defaults : [input.sessionModel]);
}

export const HOOK_DRAFT_SYSTEM_PROMPT = [
  "You turn a user's description of an automation into one Mermaide hook: a JSON object in Kiro's v1 hook format.",
  'Shape: {"name": string, "description"?: string, "trigger": string, "matcher"?: string, "action": {"type": "command", "command": string, "timeout"?: integer seconds 1-3600} | {"type": "agent", "prompt": string}}.',
  `Triggers: ${HOOK_TRIGGERS.join(", ")}.`,
  `PreToolUse and PostToolUse run before and after a tool call; their matcher is a regular expression tested against the tool name: ${MERMAIDE_TOOLS.join(", ")} (write also edits files).`,
  "PostFileCreate, PostFileSave, and PostFileDelete run on file events; their matcher is a regular expression tested against the file path relative to the workspace, for example \\.(ts|tsx)$.",
  "Stop runs when the agent is about to end its turn; SessionStart when a session starts; UserPromptSubmit before a prompt is sent; PreTaskExec and PostTaskExec around spec tasks; PreCompact before the context is compacted. Leave out the matcher when every event of the trigger should run it.",
  "A command action runs a POSIX shell line in the workspace with the event as JSON on stdin. Exit code 2 blocks PreToolUse, UserPromptSubmit, PreTaskExec, and keeps Stop from ending the turn; stderr then goes to the agent. An agent action adds its prompt as a reminder to the agent's next model call.",
  "Reply with the JSON object only: no Markdown, no explanation.",
].join("\n");

export type HookDraftOutcome =
  | { readonly kind: "drafted"; readonly hook: HookEntryJson; readonly attempts: number }
  | { readonly kind: "invalid"; readonly issues: readonly string[]; readonly attempts: number; readonly raw: string }
  | { readonly kind: "unavailable"; readonly reason: string };

export interface HookDrafterOptions {
  /** The models that may draft for a session on this model (null: the default role), by `hookDraftChain`. */
  readonly chain: (input: { readonly sessionModel: string | null }) => readonly string[];
  /** A model client over a chain (`DefaultModelClient`). */
  readonly client: (chain: readonly string[]) => ModelClient;
  /** A session's pinned model; null for the default role or no such session. */
  readonly sessionModel?: (sessionId: string) => string | null;
  /** Ids for the call when no session is given (the command palette). */
  readonly ids: { session(): SessionId; turn(): TurnId };
  readonly timeoutMs?: number;
}

/** The JSON object in a reply: fenced or bare, thinking stripped. A `{version, hooks: [one]}` file gives its entry. */
export function parseDraft(raw: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly message: string } {
  const text = raw.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/.exec(text)?.[1];
  const body = fenced ?? text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  if (!body.trim().startsWith("{")) return { ok: false, message: "the reply has no JSON object" };
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    return { ok: false, message: `the JSON doesn't parse: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (typeof value === "object" && value !== null && "hooks" in value && Array.isArray(value.hooks) && value.hooks.length === 1) return { ok: true, value: value.hooks[0] };
  return { ok: true, value };
}

export class HookDrafter {
  readonly #options: HookDrafterOptions;

  constructor(options: HookDrafterOptions) {
    this.#options = options;
  }

  async draft(input: { readonly description: string; readonly sessionId?: SessionId | null; readonly signal?: AbortSignal }): Promise<HookDraftOutcome> {
    const sessionModel = input.sessionId ? (this.#options.sessionModel?.(input.sessionId) ?? null) : null;
    const chain = this.#options.chain({ sessionModel });
    if (chain.length === 0) return { kind: "unavailable", reason: "No model may draft hooks: set the cheap role (or a default model) in models.yaml; local-only mode and sessions on a local model need a local one." };
    const client = this.#options.client(chain);
    const sessionId = input.sessionId ?? this.#options.ids.session();
    const turnId = this.#options.ids.turn();
    const messages: ModelRequest["messages"][number][] = [{ role: "user", content: [{ type: "text", text: input.description.slice(0, HOOK_DRAFT_MAX_CHARS) }] }];
    let raw = "";
    let problems: readonly string[] = [];
    for (let attempt = 1; attempt <= HOOK_DRAFT_ATTEMPTS; attempt++) {
      const reply = await this.#call(client, { sessionId, turnId, step: HOOK_DRAFT_STEP, system: HOOK_DRAFT_SYSTEM_PROMPT, messages: [...messages], tools: [] }, input.signal);
      if (reply.kind === "failed") return { kind: "unavailable", reason: `The model didn't answer: ${reply.message}` };
      raw = reply.text;
      const parsed = parseDraft(raw);
      const issues: readonly EntryIssue[] = parsed.ok ? hookEntryIssues(parsed.value) : [{ path: "", message: parsed.message }];
      if (parsed.ok && issues.length === 0) return { kind: "drafted", hook: parsed.value as HookEntryJson, attempts: attempt };
      problems = issues.map((issue) => `${issue.path || "the hook"} ${issue.message}`);
      messages.push({ role: "assistant", content: [{ type: "text", text: raw || "(no reply)" }] }, { role: "user", content: [{ type: "text", text: `That hook doesn't match the v1 schema: ${describeIssues(issues)}. Reply with the corrected JSON object only.` }] });
    }
    return { kind: "invalid", issues: problems, attempts: HOOK_DRAFT_ATTEMPTS, raw };
  }

  async #call(client: ModelClient, request: ModelRequest, signal: AbortSignal | undefined): Promise<{ readonly kind: "replied"; readonly text: string } | { readonly kind: "failed"; readonly message: string }> {
    const timeout = AbortSignal.timeout(this.#options.timeoutMs ?? HOOK_DRAFT_TIMEOUT_MS);
    let text = "";
    try {
      for await (const event of client.stream(request, signal ? AbortSignal.any([signal, timeout]) : timeout)) {
        if (event.type === "text-delta") text += event.text;
        else if (event.type === "error") return { kind: "failed", message: event.error.message };
        else if (event.type === "finish") break;
      }
    } catch (error) {
      return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
    }
    return { kind: "replied", text };
  }
}
