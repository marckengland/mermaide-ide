// The starter quality gates (R5.8; design: "Starter quality gates"): three hook templates filled
// in from the project's commands (`projectCommands`, `.mermaide/project.json` or detected), which
// the user adds in one click from the Hooks view. Each is a v1 hook entry that the hooks engine
// (task 4.5) runs like any other: POSIX shell lines, the event JSON on stdin, exit 2 to block.
//
// - After each agent edit (PostToolUse on write/edit): lint, typecheck, and the edited file's
//   related tests. Failures (exit 2) go back to the model as feedback.
// - Before a turn ends (Stop): the test command. While tests fail it exits 2 with the failures,
//   which keeps the turn going (the recursion guard caps how often).
// - Before writes (PreToolUse on write/edit): the content is scanned for private keys and common
//   API token formats, and the path for protected files (.env, keys, .git/, permissions.yaml).
//   Exit 2 blocks the write with the reason. This needs no project commands.
import type { HookEntryJson } from "./entry.ts";
import type { ProjectCommands } from "./project.ts";

export const STARTER_IDS = ["post-edit-checks", "stop-tests", "pre-write-secrets"] as const;
export type StarterId = (typeof STARTER_IDS)[number];

/** The file starter gates go into (`.mermaide/hooks/quality-gates.json` in the chosen scope). */
export const STARTER_FILE = "quality-gates";

export interface StarterGate {
  readonly id: StarterId;
  readonly name: string;
  readonly description: string;
  /** The entry to add, or null when the project has no command for it (see `unavailable`). */
  readonly hook: HookEntryJson | null;
  readonly unavailable: string | null;
}

/** Tools whose calls change files: the gates' matcher (Mermaide's names; Kiro's aliases match through the alias table). */
export const WRITE_TOOLS_MATCHER = "^(write|edit)$";

/** Run a project command in a subshell, so its own `&&`/`;` stay inside it. */
const sub = (command: string) => `( ${command} )`;

/** The edited file's path from the event JSON on stdin (`tool_input.path`), for `{files}`. */
const READ_PATH = `input=$(cat); file=$(printf '%s' "$input" | sed -n 's/.*"tool_input":{[^}]*"path":"\\([^"]*\\)".*/\\1/p' | head -n 1)`;

/** Show the last lines of `$out` on stderr and exit 2 (feedback for the model). */
const FAIL = (headline: string) => `{ printf '%s\\n' ${quote(headline)} >&2; printf '%s\\n' "$out" | tail -n 80 >&2; exit 2; }`;

/** A single-quoted shell word. */
function quote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** Content that looks like a secret: private keys, and AWS, GitHub, OpenAI/Anthropic, Slack, and Google API key formats. */
export const SECRET_PATTERN = "-----BEGIN ([A-Z]+ )?PRIVATE KEY-----|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36}|sk-(proj-|ant-)?[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}";
/** Paths the gate won't let the agent write: env files, keys, git internals, and the permissions file. */
export const PROTECTED_PATH_PATTERN = '"path":"([^"]*/)?(\\.env(\\.[^"/]*)?|[^"/]*\\.pem|[^"/]*\\.key|id_(rsa|ecdsa|ed25519)|\\.git/[^"]*|\\.mermaide/permissions\\.yaml)"';

function postEditChecks(project: ProjectCommands): StarterGate {
  const { lint, typecheck, testRelated } = project.commands;
  const steps = [lint, typecheck].filter((step): step is string => step !== undefined).map(sub);
  const related = testRelated ? `{ [ -z "$file" ] || ${sub(testRelated.replaceAll("{files}", '"$file"'))}; }` : undefined;
  const base = { id: "post-edit-checks" as const, name: "Check each agent edit", description: "After each agent edit, runs the project's lint, typecheck, and the edited file's related tests. Failures go back to the agent." };
  if (steps.length === 0 && !related) return { ...base, hook: null, unavailable: "No lint, typecheck, or test command was found. Add them to .mermaide/project.json." };
  const all = [...steps, ...(related ? [related] : [])].join(" && ");
  return {
    ...base,
    unavailable: null,
    hook: { name: base.name, description: base.description, trigger: "PostToolUse", matcher: WRITE_TOOLS_MATCHER, action: { type: "command", command: `${READ_PATH}; out=$( { ${all}; } 2>&1 ) || ${FAIL("The project's checks failed after this edit:")}`, timeout: 300 } },
  };
}

function stopTests(project: ProjectCommands): StarterGate {
  const { test } = project.commands;
  const base = { id: "stop-tests" as const, name: "Don't finish with failing tests", description: "Before the agent ends a turn, runs the project's tests. While they fail, the turn goes on with the failures." };
  if (!test) return { ...base, hook: null, unavailable: "No test command was found. Add one to .mermaide/project.json." };
  return { ...base, unavailable: null, hook: { name: base.name, description: base.description, trigger: "Stop", action: { type: "command", command: `out=$( ${sub(test)} 2>&1 ) || ${FAIL("Tests are failing. Fix them before you finish:")}`, timeout: 600 } } };
}

function preWriteSecrets(): StarterGate {
  const name = "Block secrets and protected files";
  const description = "Before the agent writes a file, blocks content that looks like a private key or an API token, and writes to .env files, keys, .git, and permissions.yaml.";
  const command = [
    "input=$(cat)",
    `if printf '%s' "$input" | grep -Eq -e ${quote(SECRET_PATTERN)}; then echo ${quote("Blocked: the content looks like a secret (a private key or an API token). Keep secrets out of files the agent writes and read them from the environment instead.")} >&2; exit 2; fi`,
    `if printf '%s' "$input" | grep -Eq -e ${quote(PROTECTED_PATH_PATTERN)}; then echo ${quote("Blocked: this is a protected file (.env, a key, .git, or permissions.yaml). Ask the user to change it.")} >&2; exit 2; fi`,
  ].join("; ");
  return { id: "pre-write-secrets", name, description, unavailable: null, hook: { name, description, trigger: "PreToolUse", matcher: WRITE_TOOLS_MATCHER, action: { type: "command", command, timeout: 10 } } };
}

/** The three starter gates, filled in from the project's commands. */
export function starterGates(project: ProjectCommands): readonly StarterGate[] {
  return [postEditChecks(project), stopTests(project), preWriteSecrets()];
}
