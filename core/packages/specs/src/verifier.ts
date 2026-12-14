// The spec task verifier (task 5.5, R3.5; design: "Task execution", "Verifier"). Before a task
// counts as done, it runs the project's confirmed commands, in this order:
//
//   1. `build`;
//   2. the task's linked tests: project.json's `testFilter` with `{test}` and `{pattern}` filled
//      in, or the whole `test` command without a pattern or a filter;
//   3. `typecheck` and `lint`, when they're configured.
//
// A failed build makes the rest moot (they'd fail on the same error), so they're skipped. The
// other checks all run, so the model gets every failure at once.
//
// Trust (R26, R10): the commands come only from a project.json the user confirmed
// (`ProjectService.commands()`); any other standing blocks verification before anything runs.
// Confirming the file doesn't allow its commands: each one is checked by the permission policy
// as a shell action, the same as the shell tool's. A deny blocks the verification; an ask goes to
// `approve` (the Core raises a permission card), and without one it's refused. What runs goes
// through the hook command runner: the shell tool's environment filter, `$env:` references, the
// OS sandbox with the workspace's profile, and its own process group, killed at the step's
// timeout. Output is redacted before it's kept or shown to the model, then cut to its end.
import { isIPv4 } from "node:net";
import { stripVTControlCharacters } from "node:util";
import type { PolicyAction, PolicyVerdict } from "@mermaide/policy";
import { wrapUntrusted } from "@mermaide/policy";
import type { ConfirmedCommands } from "@mermaide/project";
import type { ProjectFileData, TaskCheck, TaskCheckName } from "@mermaide/protocol";

/** Seconds each check may run before it's stopped, by default. */
export const DEFAULT_CHECK_TIMEOUT_SEC: Readonly<Record<TaskCheckName, number>> = { build: 600, test: 900, typecheck: 600, lint: 300, reproduction: 600, review: 1800 };
/** Characters of each check's output kept (its end, where the errors usually are). */
export const DEFAULT_CHECK_OUTPUT_CHARS = 8_000;
/**
 * What a linked-test pattern may hold. It's put into a shell line, and it comes from tasks.md (the
 * repo's text), so quotes, `$`, backticks, backslashes, `!`, `;`, `&`, `<`, `>`, and newlines are
 * refused, as is a leading `-` (it'd be read as a flag).
 */
const SAFE_PATTERN = /^(?!-)[A-Za-z0-9 _.,:@=+*?|()[\]{}^/#%~-]{1,200}$/;

/** The hook command runner's input and outcome (`CommandRunner.run`), as the verifier uses them. */
export interface VerifierRun {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutSec: number;
  readonly label: string;
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
}
export type VerifierRunOutcome =
  | { readonly kind: "exited"; readonly code: number; readonly stdout: string; readonly stderr: string; readonly sandboxed: boolean }
  | { readonly kind: "timeout"; readonly stdout: string; readonly stderr: string; readonly sandboxed: boolean }
  | { readonly kind: "aborted" }
  | { readonly kind: "failed"; readonly message: string };

/** A check whose command the policy asks about. */
export interface VerifierAsk {
  readonly check: TaskCheckName;
  readonly command: string;
  /** Where it runs (the workspace). */
  readonly cwd: string;
  readonly reason: string;
  /** The rules "Always allow" would write (empty when no rule can settle it). */
  readonly alwaysAllow: PolicyVerdict["suggestions"];
  readonly sessionId?: string;
  /** The spec task being verified, for the card's text. */
  readonly task?: VerifyInput["task"];
  /** What's being verified, in English, when it isn't a task ("Checking the reproduction of Bug Fix demo"). */
  readonly subject?: string;
}

/**
 * The answer to an ask: `allowed` runs the command; `refused` (the user denied it, nobody answered
 * in time, the IDE closed, the card couldn't be shown) blocks the verification with `reason`;
 * `stopped` means the run was stopped while it waited.
 */
export type VerifierApproval = { readonly kind: "allowed" } | { readonly kind: "refused"; readonly reason: string } | { readonly kind: "stopped" };

export interface VerifierOptions {
  /** The workspace root: every command runs there. */
  readonly workspace: string;
  /** `ProjectService`: the confirmed project.json's commands, or why there are none. */
  readonly project: { commands(): ConfirmedCommands };
  /** `PolicyEngine`: each command is a shell action. */
  readonly policy: { evaluate(action: PolicyAction): PolicyVerdict };
  /** `CommandRunner.run`: the sandbox, the environment filter, `$env:` references, timeouts. */
  readonly run: (input: VerifierRun) => Promise<VerifierRunOutcome>;
  /** The Core's redactor. */
  readonly redact: (text: string) => string;
  /** Resolves a policy ask (`cardApprover`: a permission card). Without it, a command that asks is refused. */
  readonly approve?: (ask: VerifierAsk, signal?: AbortSignal) => Promise<VerifierApproval>;
  readonly timeoutSec?: Partial<Record<TaskCheckName, number>>;
  readonly maxOutputChars?: number;
  /** Milliseconds, for durations (default `performance.now`). */
  readonly clock?: () => number;
}

export interface VerifyInput {
  /** The task's tests, as a `testFilter` pattern (test names or files). Without it, the whole `test` runs. */
  readonly pattern?: string | null;
  readonly sessionId?: string;
  /** The spec task being verified (for an approval card's text). */
  readonly task?: { readonly spec: string; readonly id: string };
  /** What's being verified when it isn't a task (a Bug Fix spec), for an approval card's text. */
  readonly subject?: string;
  readonly signal?: AbortSignal;
}

/** One command outside project.json (a Bug Fix spec's reproduction, task 5.6), checked and run like the verifier's own. */
export interface CheckInput extends Omit<VerifyInput, "pattern"> {
  readonly name: TaskCheckName;
  readonly command: string;
}

/**
 * - `passed`: every configured check passed.
 * - `failed`: a check failed, timed out, or couldn't start; `summary` is for the model.
 * - `blocked`: nothing the model can fix: project.json isn't confirmed, or the policy refused a
 *   command. The task runner raises an attention card instead of trying again.
 * - `skipped`: project.json is confirmed but configures none of the checks.
 * - `stopped`: the caller aborted.
 */
export type Verification =
  | { readonly outcome: "passed"; readonly checks: readonly TaskCheck[] }
  | { readonly outcome: "failed"; readonly checks: readonly TaskCheck[]; readonly summary: string }
  | { readonly outcome: "blocked"; readonly checks: readonly TaskCheck[]; readonly reason: string }
  | { readonly outcome: "skipped"; readonly checks: readonly TaskCheck[]; readonly reason: string }
  | { readonly outcome: "stopped"; readonly checks: readonly TaskCheck[] };

interface Step {
  readonly name: TaskCheckName;
  readonly command: string | undefined;
  readonly scope: TaskCheck["scope"];
}

/** The checks for a project.json, in order: `pattern` picks the linked tests through `testFilter`. */
export function verifierSteps(commands: ProjectFileData, pattern: string | null | undefined): Step[] {
  const linked = pattern !== undefined && pattern !== null && SAFE_PATTERN.test(pattern) && commands.testFilter !== undefined && (commands.test !== undefined || !commands.testFilter.includes("{test}"));
  const test = linked ? { command: fillFilter(commands.testFilter ?? "", commands.test ?? "", pattern), scope: "linked" as const } : { command: commands.test, scope: "full" as const };
  return [
    { name: "build", command: commands.build, scope: "full" },
    { name: "test", ...test },
    { name: "typecheck", command: commands.typecheck, scope: "full" },
    { name: "lint", command: commands.lint, scope: "full" },
  ];
}

/** Whether a linked-test pattern can go into a shell line (see `SAFE_PATTERN`). */
export const isSafeTestPattern = (pattern: string): boolean => SAFE_PATTERN.test(pattern);

const fillFilter = (template: string, test: string, pattern: string): string => template.replaceAll("{test}", test).replaceAll("{pattern}", pattern);

export class Verifier {
  readonly #options: VerifierOptions;

  constructor(options: VerifierOptions) {
    this.#options = options;
  }

  /** Whether there are commands to verify with: a confirmed project.json's, or why not. Nothing runs. */
  ready(): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    const confirmed = this.#options.project.commands();
    return confirmed.kind === "confirmed" ? { ok: true } : { ok: false, reason: confirmed.reason };
  }

  /**
   * Run one command the way the verifier runs its checks: the permission policy as a shell action
   * (a deny, or an ask nobody allows, is `denied`), the sandbox, the timeout for `name`, and the
   * output redacted and cut. It doesn't need project.json: a Bug Fix spec's reproduction is its own.
   */
  async check(input: CheckInput): Promise<TaskCheck> {
    const step: Step = { name: input.name, command: input.command, scope: "full" };
    if (input.signal?.aborted) return skipped(step, input.command, "Verification was stopped.");
    return this.#check(step, input.command, input);
  }

  async verify(input: VerifyInput = {}): Promise<Verification> {
    const confirmed = this.#options.project.commands();
    if (confirmed.kind !== "confirmed") return { outcome: "blocked", checks: [], reason: confirmed.reason };
    const steps = verifierSteps(confirmed.commands, input.pattern);
    const checks: TaskCheck[] = [];
    // Why the steps still to come are skipped, once one decided it.
    let skipWhy: string | null = null;
    let blocked: string | null = null;
    let stopped = false;
    for (const step of steps) {
      if (step.command === undefined) {
        checks.push(skipped(step, "", `Not configured in .mermaide/project.json.`));
        continue;
      }
      if (skipWhy !== null) {
        checks.push(skipped(step, step.command, skipWhy));
        continue;
      }
      if (input.signal?.aborted) {
        stopped = true;
        skipWhy = "Verification was stopped.";
        checks.push(skipped(step, step.command, skipWhy));
        continue;
      }
      const check = await this.#check(step, step.command, input);
      checks.push(check);
      if (check.status === "denied") {
        blocked = `The ${step.name} command wasn't allowed to run: ${check.output}`;
        skipWhy = `Not run: the ${step.name} command wasn't allowed.`;
      } else if (check.status === "skipped") {
        // Aborted mid-run.
        stopped = true;
        skipWhy = "Verification was stopped.";
      } else if (step.name === "build" && check.status !== "passed") {
        skipWhy = "Not run: the build didn't pass.";
      }
    }
    if (stopped) return { outcome: "stopped", checks };
    if (blocked !== null) return { outcome: "blocked", checks, reason: blocked };
    const ran = checks.filter((check) => check.status !== "skipped");
    if (ran.length === 0) return { outcome: "skipped", checks, reason: ".mermaide/project.json configures no build, test, typecheck, or lint command." };
    if (ran.every((check) => check.status === "passed")) return { outcome: "passed", checks };
    return { outcome: "failed", checks, summary: failureSummary(checks) };
  }

  async #check(step: Step, command: string, input: Omit<VerifyInput, "pattern">): Promise<TaskCheck> {
    const base = { name: step.name, command, scope: step.scope } as const;
    const verdict = this.#options.policy.evaluate({ kind: "shell", target: command, cwd: this.#options.workspace });
    if (verdict.decision === "deny") return { ...base, status: "denied", exitCode: null, durationMs: 0, output: this.#options.redact(`Denied by the permission policy: ${verdict.reason}`), sandboxed: false };
    if (verdict.decision === "ask") {
      const ask: VerifierAsk = { check: step.name, command, cwd: this.#options.workspace, reason: verdict.reason, alwaysAllow: verdict.suggestions, ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.task ? { task: input.task } : {}), ...(input.subject ? { subject: input.subject } : {}) };
      const approve = this.#options.approve;
      const answer: VerifierApproval = approve
        ? await approve(ask, input.signal).catch((error: unknown): VerifierApproval => ({ kind: "refused", reason: `the approval couldn't be asked (${error instanceof Error ? error.message : String(error)})` }))
        : { kind: "refused", reason: "it needs approval, and there's no one to ask" };
      // A refusal stands even when the run is stopping (the IDE closed while it waited): the task is blocked, and says why.
      if (answer.kind === "refused") return { ...base, status: "denied", exitCode: null, durationMs: 0, output: this.#options.redact(`Not run: ${answer.reason} (${verdict.reason})`), sandboxed: false };
      if (answer.kind === "stopped" || input.signal?.aborted) return skipped(step, command, "Verification was stopped.");
    }
    const clock = this.#options.clock ?? (() => performance.now());
    const timeoutSec = this.#options.timeoutSec?.[step.name] ?? DEFAULT_CHECK_TIMEOUT_SEC[step.name];
    const started = clock();
    const outcome = await this.#options.run({ command, cwd: this.#options.workspace, timeoutSec, label: `verify:${step.name}`, ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.signal ? { signal: input.signal } : {}) });
    const durationMs = Math.max(0, Math.round(clock() - started));
    switch (outcome.kind) {
      case "exited":
        return this.#commandResult({ ...base, status: outcome.code === 0 ? "passed" : "failed", exitCode: outcome.code, durationMs, sandboxed: outcome.sandboxed }, outcome.stdout, outcome.stderr);
      case "timeout":
        return this.#commandResult({ ...base, status: "timeout", exitCode: 124, durationMs, sandboxed: outcome.sandboxed }, outcome.stdout, outcome.stderr, `Timed out after ${timeoutSec} s and was stopped.`);
      case "aborted":
        return skipped(step, command, "Verification was stopped.");
      case "failed":
        return { ...base, status: "error", exitCode: null, durationMs, output: this.#options.redact(`Couldn't run: ${outcome.message}`), sandboxed: false };
      default: {
        const _exhaustive: never = outcome;
        return _exhaustive;
      }
    }
  }

  /** Check for diagnostics in the redacted output before keeping the bounded tail. */
  #commandResult(check: Omit<TaskCheck, "output" | "diagnostic">, stdout: string, stderr: string, note?: string): TaskCheck {
    const text = [stdout.replace(/\n+$/, ""), stderr.replace(/\n+$/, ""), note].filter((part): part is string => part !== undefined && part !== "").join("\n");
    const output = this.#options.redact(text);
    return {
      ...check,
      output: tail(output, this.#options.maxOutputChars ?? DEFAULT_CHECK_OUTPUT_CHARS),
      ...(check.sandboxed && check.status !== "passed" && reportsDeniedLoopbackListener(output) ? { diagnostic: "loopback_listener_denied" } : {}),
    };
  }
}

/** Recognize Node listener errors reported by the command. */
function reportsDeniedLoopbackListener(output: string): boolean {
  const denial = /^[ \t]*(?:Error: )?listen (?:EPERM: operation not permitted|EACCES: permission denied) (localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)(?::\d+)?[ \t]*\r?$/gim;
  for (const match of stripVTControlCharacters(output).matchAll(denial)) {
    const address = match[1]!;
    if (!address.startsWith("127.") || isIPv4(address)) return true;
  }
  return false;
}

function skipped(step: Pick<Step, "name" | "scope">, command: string, why: string): TaskCheck {
  return { name: step.name, command, scope: step.scope, status: "skipped", exitCode: null, durationMs: 0, output: why, sandboxed: false };
}

/** The last `max` characters, with a note of how many were left out. */
function tail(text: string, max: number): string {
  if (text.length <= max) return text;
  return `… [${text.length - max} characters of output left out] …\n${text.slice(-max)}`;
}

const STATUS_TEXT: Record<TaskCheck["status"], (check: TaskCheck) => string> = {
  passed: () => "passed",
  failed: (check) => `failed (exit code ${check.exitCode ?? "?"})`,
  timeout: () => "timed out",
  denied: () => "not allowed",
  error: () => "couldn't run",
  skipped: () => "skipped",
};

/**
 * What the model gets back after a failed verification: one line per check, then each failure's
 * command and output (the command's output is untrusted text, so it's wrapped as such).
 */
export function failureSummary(checks: readonly TaskCheck[]): string {
  const lines = [`Verification failed. ${checks.map((check) => `${check.name}: ${STATUS_TEXT[check.status](check)}`).join(", ")}.`];
  for (const check of checks) if (check.diagnostic === "loopback_listener_denied") lines.push(`The sandboxed ${check.name} check reported a denied loopback listener.`);
  for (const check of checks) {
    if (check.status === "passed" || check.status === "skipped") continue;
    const scope = check.scope === "linked" ? " (the task's tests)" : "";
    lines.push("", `${check.name}${scope}: \`${check.command}\` ${STATUS_TEXT[check.status](check)}`, wrapUntrusted(check.output === "" ? "(no output)" : check.output));
  }
  lines.push("", "Fix the cause, then finish the task again. The same checks run again when you're done.");
  return lines.join("\n");
}
