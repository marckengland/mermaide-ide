// Hook definitions (R5.1; design: "Hooks"). The config compiler (@mermaide/config) loads hook
// files from `.mermaide/hooks/*.json` in the workspace and `~/.mermaide/hooks/*.json`, and from
// the Kiro connector (`.kiro/hooks/*.json` unchanged, `.kiro.hook` files mapped to v1). Each file
// is checked against `schemas/v1/hooks.schema.json` there, and a file that fails is a config
// problem, not an item. Here the winning items become the hooks the engine fires: each entry of
// each file, with a stable id, a compiled matcher, and its action. An entry that still can't be
// used (a matcher that isn't a regular expression, data that doesn't parse) is reported as a
// problem with its file and skipped; the rest of the file still loads.
import type { ConfigItem, ConfigOrigin, ConfigScope } from "@mermaide/config";
import { z } from "zod";

/** The triggers of R5.1, plus the P1 git triggers (R5.9), which run through installed Git shims. */
export const HOOK_TRIGGERS = [
  "PreToolUse",
  "PostToolUse",
  "SessionStart",
  "Stop",
  "UserPromptSubmit",
  "PreTaskExec",
  "PostTaskExec",
  "PostFileCreate",
  "PostFileSave",
  "PostFileDelete",
  "PreCompact",
  "PreCommit",
  "PostCommit",
] as const;
export type HookTrigger = (typeof HOOK_TRIGGERS)[number];

/** Triggers whose matcher is tested against the tool name (and its connector aliases). */
export const TOOL_TRIGGERS: ReadonlySet<HookTrigger> = new Set(["PreToolUse", "PostToolUse"]);
/** Triggers whose matcher is tested against the file path. */
export const FILE_TRIGGERS: ReadonlySet<HookTrigger> = new Set(["PostFileCreate", "PostFileSave", "PostFileDelete"]);
/** Triggers a command hook's exit code 2 blocks (R5.3), and Stop, which exit 2 keeps from ending the turn (R5.8). */
export const BLOCKING_TRIGGERS: ReadonlySet<HookTrigger> = new Set(["PreToolUse", "UserPromptSubmit", "PreTaskExec", "Stop", "PreCommit"]);
/** Triggers whose exit-0 stdout goes to the model's context. */
export const CONTEXT_TRIGGERS: ReadonlySet<HookTrigger> = new Set(["SessionStart", "UserPromptSubmit", "PreToolUse"]);

export const DEFAULT_HOOK_TIMEOUT_SEC = 60;

const HookAction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("command"), command: z.string().min(1), timeout: z.number().int().min(1).max(3600).optional() }),
  z.object({ type: z.literal("agent"), prompt: z.string().min(1) }),
]);
export type HookAction = z.infer<typeof HookAction>;

const HookEntry = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  trigger: z.enum(HOOK_TRIGGERS),
  matcher: z.string().min(1).optional(),
  enabled: z.boolean().optional(),
  action: HookAction,
});
const HookFile = z.object({ version: z.literal("v1"), hooks: z.array(z.unknown()).min(1) });

export interface HookDefinition {
  /** Stable across compiles while the file and the entry's name stay: `<item id>/<name>`, with `#n` for a repeated name. */
  readonly id: string;
  readonly name: string;
  readonly trigger: HookTrigger;
  /** The matcher as written, or null for "every event of the trigger". */
  readonly matcher: string | null;
  /** The compiled matcher (for file paths; tool names go through the alias table). */
  readonly pattern: RegExp | null;
  readonly action: HookAction;
  readonly scope: ConfigScope;
  readonly origin: ConfigOrigin;
  readonly file: string;
}

export interface HookProblem {
  readonly file: string;
  /** A JSON pointer into the file. */
  readonly path: string;
  readonly message: string;
}

/** One entry of a hook file as the Hooks view lists it: enabled or not, with where it is in its file. */
export interface HookEntryInfo extends Omit<HookDefinition, "pattern"> {
  readonly description: string | null;
  readonly enabled: boolean;
  /** Its index in the file's `hooks` array. */
  readonly index: number;
}

export interface CompiledHooks {
  readonly hooks: readonly HookDefinition[];
  readonly problems: readonly HookProblem[];
  /** Every usable entry, disabled ones included (the Hooks view, task 4.6). */
  readonly entries?: readonly HookEntryInfo[];
}

/**
 * The hooks in the config's winning items (`ConfigSnapshot.effective`). Disabled entries are
 * left out of `hooks` (but listed in `entries`); entries that can't be used are problems.
 */
export function compileHooks(items: readonly ConfigItem[]): CompiledHooks & { readonly entries: readonly HookEntryInfo[] } {
  const hooks: HookDefinition[] = [];
  const entries: HookEntryInfo[] = [];
  const problems: HookProblem[] = [];
  for (const item of items) {
    if (item.kind !== "hook" || item.overriddenBy !== undefined) continue;
    const file = item.source.path;
    const parsed = HookFile.safeParse(item.data);
    if (!parsed.success) {
      problems.push({ file, path: "", message: `not a v1 hook file: ${issues(parsed.error)}` });
      continue;
    }
    const seen = new Map<string, number>();
    parsed.data.hooks.forEach((raw, index) => {
      const entry = HookEntry.safeParse(raw);
      if (!entry.success) {
        problems.push({ file, path: `/hooks/${index}`, message: issues(entry.error) });
        return;
      }
      const { name, description, trigger, matcher, enabled, action } = entry.data;
      const count = (seen.get(name) ?? 0) + 1;
      seen.set(name, count);
      let pattern: RegExp | null = null;
      if (matcher !== undefined) {
        try {
          pattern = new RegExp(matcher);
        } catch (error) {
          problems.push({ file, path: `/hooks/${index}/matcher`, message: `the matcher isn't a regular expression: ${error instanceof Error ? error.message : String(error)}` });
          return;
        }
      }
      const definition: HookDefinition = { id: `${item.id}/${name}${count > 1 ? `#${count}` : ""}`, name, trigger, matcher: matcher ?? null, pattern, action, scope: item.scope, origin: item.source.connector, file };
      const { pattern: _pattern, ...info } = definition;
      entries.push({ ...info, description: description ?? null, enabled: enabled !== false, index });
      if (enabled !== false) hooks.push(definition);
    });
  }
  return { hooks, problems, entries };
}

const issues = (error: z.ZodError): string => error.issues.map((issue) => `${issue.path.join(".") || "entry"}: ${issue.message}`).join("; ");
