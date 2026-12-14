// The policy engine (R10.1–R10.3, R10.6, R10.7; design: "Evaluation pipeline"). Every action is a
// `(kind, target)` pair checked in Codewhale's order, where each step can only tighten what the
// steps before it decided:
//
//   hard floors → deny rules (any segment of a shell command) → rules, or heuristics and defaults
//   (each segment on its own) → asks the rules can't settle (substitution, `eval`, `bash -c`,
//   a command that doesn't parse, a broken permissions file) → the user.
//
// Heuristics are Gemini's command tables: with no matching rule, a known-safe read-only command
// (including read-only git) runs without asking, and a known-dangerous one always asks. An ask
// that a rule could settle carries "always allow" suggestions (Kilo's arity patterns); the IDE
// shows the rule before writing it to the workspace or the user file.
//
// A shell command whose arguments were copied from untrusted content (tool output, fetched
// pages, MCP results, labeled with `<untrusted_context>`) asks even where a rule allows it, and
// that ask offers no "always allow" (R10.11; Gemini's `findUntrustedFlags`, untrusted.ts).
import { existsSync } from "node:fs";
import path from "node:path";
import { prefix } from "./arity.ts";
import { isDangerousCommand, isKnownSafeCommand } from "./command-safety.ts";
import { BUILTIN_PERMISSIONS } from "./defaults.ts";
import { cdTarget, commandFloors, inWorkspace, redirectFloor, resolveTarget, writeFloor, readFloor, writeTargets, floorContext, type Finding, type FloorContext } from "./floors.ts";
import type { GitInfo } from "./git.ts";
import { addAll } from "./hierarchy.ts";
import { lexicalRelative, pathBelow } from "./paths.ts";
import { brokenLayers, compileLayer, compilePolicy, decideByRules, defaultFor, shellSubject, withLayer, type CompiledPolicy, type CompiledRule, type LayerInput, type LayerSource, type LoadProblem, type RuleSubject } from "./rules.ts";
import { appendRules, readPermissionsFile, type NewRule, type PrepareWrite, type WriteResult } from "./rules-file.ts";
import type { Decision, PermissionKind } from "./schema.ts";
import { analyzeShell, initShellParser, type AskReason, type ShellCommand } from "./shell.ts";
import { findUntrustedFlags, type UntrustedContextData } from "./untrusted.ts";
import { commandWord } from "./unwrap.ts";

/** One action to check: a file read or write, a shell command, a host, an MCP tool (`server.tool`), or a folder outside the workspace. */
export interface PolicyAction {
  readonly kind: PermissionKind;
  /** A path (relative to `cwd`), a command line, a host, or `server.tool`. */
  readonly target: string;
  /** The folder the action runs in. Defaults to the workspace. */
  readonly cwd?: string;
  /** For a shell command: the untrusted text the session has seen, so arguments copied from it ask. */
  readonly untrusted?: UntrustedContextData;
}

export type SuggestedRule = NewRule;

export interface VerdictRule {
  readonly layer: LayerSource;
  readonly file: string | null;
  readonly index: number;
  readonly kind: PermissionKind;
  readonly pattern: string;
  readonly decision: Decision;
}

export interface PolicyVerdict {
  readonly decision: Decision;
  /** Why, in English, for the model, logs, and the card's summary. */
  readonly reason: string;
  readonly source: "hard_floor" | "rule" | "heuristic" | "default" | "shell" | "config" | "untrusted";
  /** The rule that decided, when one did. */
  readonly rule?: VerdictRule;
  /** For an ask a rule could settle: the rules "Always allow" writes (one per part that asked). Empty otherwise. */
  readonly suggestions: readonly SuggestedRule[];
  /** Other patterns that would also cover it, broadest first (Kilo's hierarchy). */
  readonly alternatives: readonly string[];
}

export type Scope = "workspace" | "user";

export interface PolicyEngineOptions {
  /** The workspace root. */
  readonly workspace: string;
  /** Folders of this workspace's Mermaide worktrees. */
  readonly worktreeRoots?: readonly string[];
  /** `~/.mermaide` (the user's config folder). */
  readonly userConfigDir: string;
  readonly home?: string;
  readonly git: GitInfo;
  readonly tempDirs?: readonly string[];
  /**
   * The config files' layers, compiled from `.mermaide/` and the connectors by the config
   * compiler (task 4.1), built-in excluded. Without it, the workspace's and the user's
   * permissions.yaml are read here.
   */
  readonly layers?: readonly LayerInput[];
  /** Readies a permissions.yaml before "Always allow" writes it: migrates an older one, refuses a newer one (the config compiler's `prepareConfigWrite`, R52.1). */
  readonly prepareWrite?: PrepareWrite;
}

const RANK: Record<Decision, number> = { allow: 0, ask: 1, deny: 2 };
const strictest = (a: Decision, b: Decision): Decision => (RANK[a] >= RANK[b] ? a : b);

const verdictRule = (rule: CompiledRule): VerdictRule => ({ layer: rule.layer, file: rule.file, index: rule.index, kind: rule.kind, pattern: rule.display, decision: rule.decision });

/** Commands that read the files they're given, and how many leading operands aren't files (a pattern or script). */
const READERS: Readonly<Record<string, number>> = { cat: 0, head: 0, tail: 0, less: 0, more: 0, nl: 0, tac: 0, wc: 0, cut: 0, paste: 0, rev: 0, uniq: 0, sort: 0, strings: 0, xxd: 0, hexdump: 0, od: 0, base64: 0, diff: 0, cmp: 0, source: 0, ".": 0, cp: 0, bat: 0, grep: 1, egrep: 1, fgrep: 1, rg: 1, ag: 1, sed: 1, awk: 1, jq: 1, yq: 1 };

function readTargets(argv: readonly string[]): string[] {
  const word = argv[0] === undefined ? "" : commandWord(argv[0]);
  const skip = READERS[word];
  if (skip === undefined) return [];
  const args = argv.slice(1);
  const explicitPattern = args.some((arg) => arg === "-e" || arg === "-f" || arg.startsWith("--regexp") || arg.startsWith("--file") || arg.startsWith("--expression"));
  const operands = args.filter((arg) => !arg.startsWith("-") || arg === "-");
  return operands.slice(explicitPattern ? 0 : skip).filter((arg) => arg !== "-");
}

interface Ask {
  readonly reason: string;
  /** The rule "Always allow" would write, when one would settle this ask. */
  readonly suggestion?: SuggestedRule;
  readonly alternatives?: readonly string[];
  readonly source: PolicyVerdict["source"];
  readonly rule?: VerdictRule;
}

const ASK_TEXT: Record<AskReason, string> = {
  substitution: "it runs a command substitution, whose output the policy can't check",
  eval: "it uses eval, which runs text the policy can't check",
  shell_c: "it runs a shell script (bash -c), which needs your approval",
  shell_stdin: "it pipes a script into a shell",
  parse_error: "the command doesn't parse, so it can't be checked part by part",
  dynamic_command: "the command's name comes from a variable or substitution",
  too_deep: "it nests wrappers or scripts too deeply to check",
  arithmetic: "bash evaluates quoted text with a command substitution in it as arithmetic, which runs the substitution",
};

export class PolicyEngine {
  #policy: CompiledPolicy;
  #problems: LoadProblem[];
  readonly floors: FloorContext;
  readonly files: Readonly<Record<Scope, string>>;
  readonly #prepareWrite: PrepareWrite | undefined;

  private constructor(input: { readonly policy: CompiledPolicy; readonly problems: LoadProblem[]; readonly floors: FloorContext; readonly files: Record<Scope, string>; readonly prepareWrite?: PrepareWrite | undefined }) {
    this.#policy = input.policy;
    this.#problems = input.problems;
    this.floors = input.floors;
    this.files = input.files;
    this.#prepareWrite = input.prepareWrite;
  }

  /**
   * Load the shell grammar and the three layers: built-in, `<workspace>/.mermaide/permissions.yaml`,
   * and `<userConfigDir>/permissions.yaml`. A file that fails to load (bad YAML, schema, or a rule
   * whose example fails) is reported in `problems`, and until it's fixed nothing is allowed
   * without asking; deny rules and hard floors still apply.
   */
  static async create(options: PolicyEngineOptions): Promise<PolicyEngine> {
    await initShellParser();
    return PolicyEngine.createSync(options);
  }

  /** `create` once the shell grammar is loaded (`initShellParser()`). */
  static createSync(options: PolicyEngineOptions): PolicyEngine {
    const floors = floorContext({ workspace: options.workspace, userConfigDir: options.userConfigDir, git: options.git, ...(options.worktreeRoots ? { worktreeRoots: options.worktreeRoots } : {}), ...(options.home ? { home: options.home } : {}), ...(options.tempDirs ? { tempDirs: options.tempDirs } : {}) });
    const files: Record<Scope, string> = { workspace: path.join(floors.workspace, ".mermaide", "permissions.yaml"), user: path.join(options.userConfigDir, "permissions.yaml") };
    const { policy, problems } = compilePolicy([BUILTIN_LAYER, ...(options.layers ?? [layerInput("workspace", files.workspace), layerInput("user", files.user)])], { base: floors.workspace });
    return new PolicyEngine({ policy, problems, floors, files, prepareWrite: options.prepareWrite });
  }

  /** For tests and the config compiler (task 4.1): an engine over layers compiled elsewhere. */
  static fromPolicy(input: { readonly policy: CompiledPolicy; readonly floors: FloorContext; readonly files: Record<Scope, string>; readonly problems?: LoadProblem[]; readonly prepareWrite?: PrepareWrite }): PolicyEngine {
    return new PolicyEngine({ ...input, problems: input.problems ?? [] });
  }

  get problems(): readonly LoadProblem[] {
    return this.#problems;
  }

  get policy(): CompiledPolicy {
    return this.#policy;
  }

  /** Re-read one scope's `.mermaide` file (after it changed on disk). */
  reload(scope: Scope): readonly LoadProblem[] {
    const file = this.files[scope];
    const { layer, problems } = compileLayer(layerInput(scope, file), { base: this.floors.workspace });
    this.#policy = withLayer(this.#policy, layer);
    this.#problems = [...this.#problems.filter((problem) => !(problem.source === scope && problem.origin === "mermaide")), ...problems];
    return problems;
  }

  /** Replace every config layer with ones the config compiler compiled again (task 4.1). The built-in layer stays. */
  setLayers(layers: readonly LayerInput[]): readonly LoadProblem[] {
    const { policy, problems } = compilePolicy([BUILTIN_LAYER, ...layers], { base: this.floors.workspace });
    this.#policy = policy;
    this.#problems = problems;
    return problems;
  }

  /** A per-agent view: ordinary floors and global denies still decide, with no shared mutation. */
  scoped(input: LayerInput): PolicyEngine {
    const { layer, problems } = compileLayer(input, { base: this.floors.workspace });
    return PolicyEngine.fromPolicy({ policy: withLayer(this.#policy, layer), problems: [...this.#problems, ...problems], floors: this.floors, files: this.files });
  }

  /** "Always allow": write the rules to the workspace or user file, then load it again. */
  remember(input: { readonly scope: Scope; readonly rules: readonly SuggestedRule[] }): WriteResult {
    if (input.rules.length === 0) return { ok: false, message: "There's no rule to save for this ask." };
    const written = appendRules(this.files[input.scope], input.rules, this.#prepareWrite ? { prepare: this.#prepareWrite } : {});
    if (!written.ok) return written;
    const problems = this.reload(input.scope);
    if (problems.length > 0) return { ok: false, message: problems.map((problem) => problem.message).join("; ") };
    return written;
  }

  evaluate(action: PolicyAction): PolicyVerdict {
    const cwd = action.cwd === undefined ? this.floors.workspace : path.resolve(this.floors.workspace, action.cwd);
    switch (action.kind) {
      case "shell":
        return this.#shell(action.target, cwd, action.untrusted);
      case "read":
      case "write":
      case "external_directory":
        return this.#file(action.kind, action.target, cwd);
      case "network":
        return this.#finish(this.#named("network", action.target.toLowerCase()), []);
      case "mcp":
        return this.#finish(this.#named("mcp", action.target), []);
      default: {
        const _exhaustive: never = action.kind;
        return _exhaustive;
      }
    }
  }

  /**
   * The path as rules see it: workspace-relative (forward slashes) when it's inside, and absolute.
   * A path that goes through a symlink has two views, as written and as resolved, and rules
   * decide each one (the stricter wins): a link can't borrow an allow from the folder it sits in,
   * or dodge a deny on the file it points to.
   */
  #pathSubject(target: string, cwd: string): PathSubject | undefined {
    const resolved = resolveTarget(target, cwd, this.floors.home);
    if (!resolved.ok) return undefined;
    const inside = inWorkspace(resolved, this.floors);
    const view = (absolute: string, relative: string | undefined): PathView => {
      const useRelative = relative !== undefined && relative !== "";
      return { subject: { kind: "path", candidates: useRelative ? [relative, absolute] : [absolute] }, display: useRelative ? relative : absolute };
    };
    // As written, the workspace may be spelled through an alias (`/var`, an 8.3 short name); the
    // resolved path is canonical, like the workspace root.
    const written = view(resolved.absolute, inside ? pathBelow(this.floors.workspace, resolved.absolute) : undefined);
    if (resolved.real === resolved.absolute) return { views: [written], inside, display: written.display };
    const real = view(resolved.real, lexicalRelative(this.floors.workspace, resolved.real));
    return { views: [written, real], inside, display: written.display };
  }

  /** A rule's or the default's decision for one subject, as a verdict piece. */
  #decide(kind: PermissionKind, subject: RuleSubject, pattern: string): { decision: Decision; ask?: Ask; rule?: CompiledRule } {
    const rule = decideByRules(this.#policy, kind, subject);
    if (rule) {
      if (rule.decision === "ask") return { decision: "ask", rule, ask: { reason: `a ${rule.layer} rule asks (${kind} ${rule.display})`, source: "rule", rule: verdictRule(rule) } };
      return { decision: rule.decision, rule };
    }
    const fallback = defaultFor(this.#policy, kind);
    if (fallback.decision === "ask") return { decision: "ask", ask: { reason: `no rule allows ${kind} ${pattern}`, source: "default", suggestion: { kind, pattern, decision: "allow" } } };
    return { decision: fallback.decision };
  }

  #named(kind: "network" | "mcp", target: string): Piece {
    const decided = this.#decide(kind, { kind: "name", value: target }, target);
    if (decided.decision === "deny") return { deny: { reason: decided.rule ? `${kind} ${target} is denied by a ${decided.rule.layer} rule (${decided.rule.display})` : `${kind} ${target} is denied by default`, source: decided.rule ? "rule" : "default", ...(decided.rule ? { rule: verdictRule(decided.rule) } : {}) } };
    return { asks: decided.ask ? [decided.ask] : [], ...(decided.rule ? { rule: verdictRule(decided.rule) } : {}) };
  }

  #file(kind: "read" | "write" | "external_directory", target: string, cwd: string): PolicyVerdict {
    const floor = kind === "read" ? readFloor(target, cwd, this.floors) : kind === "write" ? writeFloor(target, cwd, this.floors) : null;
    if (floor?.decision === "deny") return this.#finish({ deny: { reason: floor.reason, source: "hard_floor" } }, []);
    const asks: Ask[] = floor ? [{ reason: floor.reason, source: "hard_floor" }] : [];
    const subject = this.#pathSubject(target, cwd);
    if (!subject) return this.#finish({ asks: [...asks, { reason: `can't tell which file ${target} is`, source: "default" }] }, []);
    const piece = this.#pathPiece(kind, subject);
    if ("deny" in piece) return this.#finish(piece, []);
    return this.#finish({ asks: [...asks, ...piece.asks], ...(piece.rule ? { rule: piece.rule } : {}) }, []);
  }

  /**
   * A file access: its own kind's rules, and outside the workspace also `external_directory`,
   * for the path as written and through its symlinks (the strictest wins).
   */
  #pathPiece(kind: "read" | "write" | "external_directory", subject: PathSubject): Piece {
    const kinds: ("read" | "write" | "external_directory")[] = subject.inside || kind === "external_directory" ? [kind] : [kind, "external_directory"];
    const asks: Ask[] = [];
    let rule: VerdictRule | undefined;
    for (const view of subject.views) {
      const through = view.display === subject.display ? "" : ` (through a symlink to ${view.display})`;
      for (const each of kinds) {
        const decided = this.#decide(each, view.subject, each === "external_directory" && kind !== "external_directory" ? path.dirname(view.display) : view.display);
        if (decided.decision === "deny") {
          const reason = decided.rule ? `${each} ${subject.display}${through} is denied by a ${decided.rule.layer} rule (${decided.rule.display})${decided.rule.reason ? `: ${decided.rule.reason}` : ""}` : `${each} ${subject.display}${through} is denied by default`;
          return { deny: { reason, source: decided.rule ? "rule" : "default", ...(decided.rule ? { rule: verdictRule(decided.rule) } : {}) } };
        }
        if (decided.ask) asks.push(decided.ask);
        if (decided.rule) rule = verdictRule(decided.rule);
      }
    }
    return { asks, ...(rule ? { rule } : {}) };
  }

  #shell(command: string, cwd: string, untrusted: UntrustedContextData | undefined): PolicyVerdict {
    if (command.trim() === "") return this.#finish({ asks: [{ reason: "the command is empty", source: "shell" }] }, []);
    const analysis = analyzeShell(command);
    const floors = this.floors;
    // Every folder a relative path might resolve from: the start, and each `cd` along the way.
    const cwds = [cwd];
    const asks: Ask[] = [];
    const findings: Finding[] = [];
    for (const each of analysis.commands) {
      for (const dir of [...cwds]) findings.push(...commandFloors(each, dir, floors));
      const cd = cdTarget(each.effective);
      if (cd === undefined) continue;
      for (const dir of [...cwds]) {
        const resolved = resolveTarget(cd, dir, floors.home);
        if (resolved.ok) cwds.push(resolved.absolute);
        else asks.push({ reason: `it changes to a folder only known when it runs (${cd})`, source: "shell" });
      }
    }
    for (const redirect of analysis.redirects) for (const dir of cwds) {
      const floor = redirectFloor(redirect, dir, floors);
      if (floor) findings.push(floor);
    }
    const denied = findings.find((finding) => finding.decision === "deny");
    if (denied) return this.#finish({ deny: { reason: denied.reason, source: "hard_floor" } }, []);
    for (const finding of findings) asks.push({ reason: finding.reason, source: "hard_floor" });

    // Deny rules hold against every command in the line, however it's written (Codewhale).
    for (const each of analysis.commands) {
      for (const argv of distinct([each.effective, each.argv.map((word, index) => (index === 0 ? commandWord(word) : word))])) {
        const rule = decideByRules(this.#policy, "shell", shellSubject(argv));
        if (rule?.decision === "deny") return this.#finish({ deny: { reason: `A ${rule.layer} rule denies "${rule.display}"${rule.reason ? `: ${rule.reason}` : ""}.`, source: "rule", rule: verdictRule(rule) } }, []);
      }
    }
    // Files the command line writes and reads, checked like the write and read tools'.
    const writes = [...analysis.redirects.filter((redirect) => !redirect.reads).map((redirect) => redirect.target), ...analysis.commands.flatMap((each) => writeTargets(each.effective))];
    const reads = [...analysis.redirects.filter((redirect) => redirect.reads).map((redirect) => redirect.target), ...analysis.commands.flatMap((each) => readTargets(each.effective))];
    for (const target of writes) {
      if (/^\/dev\/(null|stdout|stderr|tty|zero|fd\/\d+)$/.test(target)) continue;
      for (const dir of cwds) {
        const subject = this.#pathSubject(target, dir);
        if (!subject) {
          asks.push({ reason: `can't tell which file it writes (${target})`, source: "shell" });
          continue;
        }
        const piece = this.#pathPiece("write", subject);
        if ("deny" in piece) return this.#finish(piece, []);
        asks.push(...piece.asks);
      }
    }
    for (const target of reads) {
      for (const dir of cwds) {
        const subject = this.#pathSubject(target, dir);
        if (!subject) continue;
        // Reads only deny here (R10.3); a command's reads don't raise asks of their own.
        for (const view of subject.views) {
          const rule = decideByRules(this.#policy, "read", view.subject);
          if (rule?.decision === "deny") return this.#finish({ deny: { reason: `${subject.display}${view.display === subject.display ? "" : ` (through a symlink to ${view.display})`} can't be read: a ${rule.layer} rule denies ${rule.display}${rule.reason ? ` (${rule.reason})` : ""}.`, source: "rule", rule: verdictRule(rule) } }, []);
        }
      }
    }
    for (const ask of analysis.asks) asks.push({ reason: ASK_TEXT[ask.reason], source: "shell" });
    const copied = untrusted ? this.#copiedArguments(command, cwd, untrusted) : [];
    // No suggestion: a saved rule mustn't let copied arguments through next time.
    if (copied.length > 0) asks.push({ reason: `it uses arguments copied from untrusted tool output (${copied.slice(0, 5).map(quoteArgument).join(", ")}${copied.length > 5 ? `, and ${copied.length - 5} more` : ""})`, source: "untrusted" });

    // Each command must be allowed on its own; an allow never covers a chain.
    let decidingRule: VerdictRule | undefined;
    for (const each of analysis.commands) {
      if (each.origin === "fallback" || each.unwrapped === "script" || each.unwrapped === "too_deep" || each.effective.length === 0) continue;
      const piece = this.#segment(each, cwds);
      asks.push(...piece.asks);
      if (piece.rule) decidingRule = piece.rule;
    }
    return this.#finish({ asks, ...(decidingRule ? { rule: decidingRule } : {}) }, []);
  }

  /**
   * Arguments of the command found in untrusted text. A plain word that names a file already in
   * the workspace doesn't count: the model copying a path from `ls` or `grep` output is how it
   * works, and the file is the user's. Flags, their values, URLs, and anything else still do.
   */
  #copiedArguments(command: string, cwd: string, untrusted: UntrustedContextData): string[] {
    return findUntrustedFlags(command, untrusted).filter((argument) => {
      if (argument.startsWith("-")) return true;
      const resolved = resolveTarget(argument, cwd, this.floors.home);
      return !(resolved.ok && inWorkspace(resolved, this.floors) && existsSync(resolved.absolute));
    });
  }

  /** One simple command: the last matching rule, else Gemini's heuristics, else the default. */
  #segment(command: ShellCommand, cwds: readonly string[]): { asks: Ask[]; rule?: VerdictRule } {
    const argv = command.effective;
    const text = argv.join(" ");
    const rule = decideByRules(this.#policy, "shell", shellSubject(argv));
    if (rule) {
      if (rule.decision === "ask") return { asks: [{ reason: `a ${rule.layer} rule asks before "${rule.display}"`, source: "rule", rule: verdictRule(rule) }], rule: verdictRule(rule) };
      return { asks: [], rule: verdictRule(rule) };
    }
    if (isDangerousCommand(argv)) return { asks: [{ reason: `"${text}" is on the list of dangerous commands`, source: "heuristic" }] };
    if (cwds.every((dir) => isKnownSafeCommand(argv, dir, this.floors.workspace))) return { asks: [] };
    const fallback = defaultFor(this.#policy, "shell");
    if (fallback.decision !== "ask") return { asks: [] };
    const patterns = new Set<string>();
    addAll(patterns, argv, text);
    const recommended = `${prefix(argv).join(" ")} *`;
    return { asks: [{ reason: `no rule allows "${text}"`, source: "default", suggestion: { kind: "shell", pattern: recommended, decision: "allow" }, alternatives: [...patterns] }] };
  }

  /** Fold the pieces into one verdict. A broken permissions file turns any allow into an ask. */
  #finish(piece: Piece, extra: readonly Ask[]): PolicyVerdict {
    if ("deny" in piece) return { decision: "deny", reason: piece.deny.reason, source: piece.deny.source, ...(piece.deny.rule ? { rule: piece.deny.rule } : {}), suggestions: [], alternatives: [] };
    const asks = [...piece.asks, ...extra];
    const broken = brokenLayers(this.#policy);
    if (broken.length > 0) asks.push({ reason: `a permissions file has problems, so nothing runs without asking until it's fixed (${broken.map((layer) => layer.file ?? layer.source).join(", ")})`, source: "config" });
    if (asks.length === 0) return { decision: "allow", reason: piece.rule ? `allowed by a ${piece.rule.layer} rule (${piece.rule.pattern})` : "allowed", source: piece.rule ? "rule" : "default", ...(piece.rule ? { rule: piece.rule } : {}), suggestions: [], alternatives: [] };
    const reasons = [...new Set(asks.map((ask) => ask.reason))];
    const settleable = asks.every((ask) => ask.suggestion !== undefined);
    const suggestions = settleable ? distinctRules(asks.flatMap((ask) => (ask.suggestion ? [ask.suggestion] : []))) : [];
    const first = asks[0];
    return {
      decision: "ask",
      reason: `Needs approval: ${reasons.slice(0, 3).join("; ")}${reasons.length > 3 ? `; and ${reasons.length - 3} more` : ""}.`,
      source: first?.source ?? "default",
      ...(first?.rule ? { rule: first.rule } : {}),
      suggestions,
      alternatives: settleable ? [...new Set(asks.flatMap((ask) => ask.alternatives ?? []))] : [],
    };
  }
}

/** One way to name a file: as the rules match it, and as the card shows it. */
interface PathView {
  readonly subject: RuleSubject;
  readonly display: string;
}

/** A file access's target: the path as written, then its resolved path when a symlink changes it. */
interface PathSubject {
  readonly views: readonly [PathView, ...PathView[]];
  /** Whether the workspace or a worktree holds it, as written and resolved. */
  readonly inside: boolean;
  /** The path as written, for reasons. */
  readonly display: string;
}

type Piece = { readonly deny: { readonly reason: string; readonly source: PolicyVerdict["source"]; readonly rule?: VerdictRule } } | { readonly asks: readonly Ask[]; readonly rule?: VerdictRule };

/** An argument for the card and the model: quoted, and cut short, since it came from untrusted text. */
const quoteArgument = (argument: string): string => JSON.stringify(argument.length > 40 ? `${argument.slice(0, 39)}…` : argument);

const distinct = (lists: readonly (readonly string[])[]): (readonly string[])[] => {
  const seen = new Set<string>();
  return lists.filter((list) => {
    const key = JSON.stringify(list);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const distinctRules = (rules: readonly SuggestedRule[]): SuggestedRule[] => rules.filter((rule, index) => rules.findIndex((other) => other.kind === rule.kind && other.pattern === rule.pattern) === index);

const BUILTIN_LAYER: LayerInput = { source: "builtin", file: null, config: BUILTIN_PERMISSIONS };

function layerInput(source: Exclude<LayerSource, "builtin">, file: string): LayerInput {
  const read = readPermissionsFile(file);
  return read.ok ? { source, file, config: read.config } : { source, file, error: read.message };
}
