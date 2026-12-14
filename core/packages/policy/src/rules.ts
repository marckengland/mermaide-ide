// The rule engine (R10.1–R10.3): permissions.yaml layers compiled into matchers.
//
// Layers go in precedence order, like Gemini's policy tiers: the built-in defaults, then the
// permission files other tools' connectors report (R32, task 4.1: lowest first, in the order the
// config compiler gives them), then the workspace's `.mermaide/permissions.yaml`, then the user's
// `~/.mermaide/permissions.yaml`. Mermaide's own files come after every connector file, so they
// always win over another tool's (R32.4), and the user's file still wins over the workspace's.
// Inside a layer the last matching rule wins (Kilo's `evaluate`). Across layers the later layer's
// verdict wins, except that a deny from a config file survives every merge: no other file's
// allow can undo it (Codewhale's hard deny prefixes, design: "a deny rule from any source
// survives the merge"). The built-in secret-file denies are defaults, so a rule may allow them
// (R10.3: "unless a rule explicitly allows them"). Deny rules match shell commands more loosely
// than allow rules (deny-match.ts), because over-matching is the safe direction for a deny.
//
// Shell rules match each simple command on its own, never a whole chain. A rule is a wildcard
// `pattern` or a Codex `prefix`, and may carry `match`/`notMatch` examples, checked here when the
// file loads: a rule whose examples fail makes the load fail.
import { createHash } from "node:crypto";
import path from "node:path";
import { deniedPrefixMatches } from "./deny-match.ts";
import { canonicalPath, type PathOptions } from "./paths.ts";
import { checkExamples, expandPrefix, matchesPrefix, type PrefixPattern } from "./prefix-rule.ts";
import { PERMISSION_KINDS, PermissionsFile, type Decision, type PermissionKind, type PermissionRuleConfig } from "./schema.ts";
import { analyzeShell } from "./shell.ts";
import { match as wildcard } from "./wildcard.ts";

export type LayerSource = "builtin" | "workspace" | "user";
/** Where a layer's file comes from: Mermaide's own `.mermaide/` folder, or another tool's, through its connector (R32). */
export type LayerOrigin = "mermaide" | (string & {});

/** Precedence rank (higher wins): built-in, connector files (in the order given), the workspace's `.mermaide` file, the user's. */
const rank = (layer: { readonly source: LayerSource; readonly origin?: LayerOrigin | undefined }): number =>
  layer.source === "builtin" ? 0 : (layer.origin ?? "mermaide") !== "mermaide" ? 1 : layer.source === "workspace" ? 2 : 3;
/** A stable sort by rank: layers of the same rank keep the caller's order. */
const byRank = <T extends { readonly source: LayerSource; readonly origin?: LayerOrigin | undefined }>(layers: readonly T[]): T[] =>
  layers.map((layer, index) => ({ layer, index })).sort((a, b) => rank(a.layer) - rank(b.layer) || a.index - b.index).map((entry) => entry.layer);

/** What a rule is matched against. */
export type RuleSubject =
  /** One simple command: its unwrapped argv and that argv joined by spaces. */
  | { readonly kind: "shell"; readonly argv: readonly string[]; readonly text: string }
  /** A file: its workspace-relative path (when it's inside) and its absolute path. */
  | { readonly kind: "path"; readonly candidates: readonly string[] }
  /** A host (network) or `server.tool` (mcp). */
  | { readonly kind: "name"; readonly value: string };

export interface CompiledRule {
  readonly kind: PermissionKind;
  readonly decision: Decision;
  /** The pattern as written, or the prefix as JSON. */
  readonly display: string;
  /** Binds compiled matcher provenance, including prefix syntax and resolved path patterns. */
  readonly matcherIdentity?: string;
  readonly layer: LayerSource;
  readonly file: string | null;
  readonly index: number;
  readonly reason?: string;
  readonly matches: (subject: RuleSubject) => boolean;
}

export interface CompiledLayer {
  readonly source: LayerSource;
  readonly origin: LayerOrigin;
  readonly file: string | null;
  readonly rules: readonly CompiledRule[];
  readonly defaults: { readonly [K in PermissionKind]?: Decision | undefined };
  /** Native files may opt in to model review; connector settings never enable it. */
  readonly reviewer?: PermissionsFile["reviewer"];
  /** Why the file couldn't be loaded. A broken layer allows nothing: every action it could have decided asks. */
  readonly broken: string | null;
}

export interface CompiledPolicy {
  readonly layers: readonly CompiledLayer[];
}

export interface LoadProblem {
  readonly source: LayerSource;
  readonly origin: LayerOrigin;
  readonly file: string | null;
  readonly message: string;
}

export type LayerInput = { readonly source: LayerSource; readonly file: string | null; /** Default `mermaide`. */ readonly origin?: LayerOrigin } & ({ readonly config: unknown } | { readonly error: string });

export interface RuleHit {
  readonly rule: CompiledRule;
}

/** A shell example as argv: the first command of the parsed line, unwrapped. */
function shellExample(example: string): readonly string[] | undefined {
  const analysis = analyzeShell(example);
  const first = analysis.commands.find((command) => command.origin === "command");
  if (!analysis.parsed || first === undefined) return undefined;
  return first.effective;
}

export function shellSubject(argv: readonly string[]): RuleSubject {
  return { kind: "shell", argv, text: argv.join(" ") };
}

function subjectFor(kind: PermissionKind, target: string): RuleSubject {
  switch (kind) {
    case "shell":
      return shellSubject(shellExample(target) ?? target.split(/\s+/));
    case "read":
    case "write":
    case "external_directory":
      return { kind: "path", candidates: [target] };
    case "network":
    case "mcp":
      return { kind: "name", value: target };
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

/** How path rules are compiled. */
export interface CompileOptions extends PathOptions {
  /**
   * The folder targets resolve from (the workspace): a rooted pattern without a drive
   * (`/tmp/**` on Windows) takes this folder's drive, as a target `/tmp/x` does. Default: the
   * process's working folder, which may be on another drive than the workspace.
   */
  readonly base?: string;
}

/**
 * An absolute path pattern as written, as the OS resolves it, and with the folder before its
 * first wildcard resolved through symlinks. Targets are matched by their resolved paths
 * (policy.ts), so the pattern's folder must be spelled the same way: on Windows `/tmp/**` is
 * `C:\tmp\**` when the workspace is on C:, as the target `/tmp/x` is `C:\tmp\x`, and on macOS
 * `/tmp/**` must also cover `/private/tmp/…`. Only the pattern's own folder is resolved: a
 * symlink inside it still resolves to wherever it points, outside the pattern.
 */
function resolvedPatterns(pattern: string, options: CompileOptions): string[] {
  const p = options.path ?? path;
  if (!p.isAbsolute(pattern)) return [pattern];
  const glob = pattern.search(/[*?]/);
  const literal = glob === -1 ? pattern : pattern.slice(0, glob);
  const cut = glob === -1 ? pattern.length : Math.max(literal.lastIndexOf("/"), literal.lastIndexOf("\\"));
  if (cut <= 0) return [pattern];
  const folder = pattern.slice(0, cut);
  const rest = pattern.slice(cut);
  const absolute = options.base === undefined ? p.resolve(folder) : p.resolve(options.base, folder);
  const resolved = canonicalPath(absolute, options);
  // The wildcard matcher folds `\` to `/`, so the spellings are compared the same way.
  const spellings = new Map([pattern, `${absolute}${rest}`, `${resolved}${rest}`].map((each) => [each.replaceAll("\\", "/"), each]));
  return [...spellings.values()];
}

function matcherFor(rule: PermissionRuleConfig, prefixes: readonly PrefixPattern[] | undefined, options: CompileOptions): (subject: RuleSubject) => boolean {
  const pattern = rule.pattern;
  if (prefixes !== undefined) return (subject) => subject.kind === "shell" && prefixes.some((prefix) => matchesPrefix(prefix, subject.argv) !== undefined);
  if (pattern === undefined) return () => false;
  switch (rule.kind) {
    case "shell": {
      const words = pattern.split(/\s+/).filter(Boolean);
      return rule.decision === "deny"
        ? (subject) => subject.kind === "shell" && (wildcard(subject.text, pattern) || deniedPrefixMatches(words, subject.argv))
        : (subject) => subject.kind === "shell" && wildcard(subject.text, pattern);
    }
    case "read":
    case "write":
    case "external_directory": {
      const patterns = resolvedPatterns(pattern, options);
      return (subject) => subject.kind === "path" && subject.candidates.some((candidate) => patterns.some((each) => wildcard(candidate, each)));
    }
    case "network":
      return (subject) => subject.kind === "name" && wildcard(subject.value.toLowerCase(), pattern.toLowerCase());
    case "mcp":
      return (subject) => subject.kind === "name" && wildcard(subject.value, pattern);
    default: {
      const _exhaustive: never = rule.kind;
      return _exhaustive;
    }
  }
}

function compileRule(rule: PermissionRuleConfig, where: { readonly source: LayerSource; readonly origin: LayerOrigin; readonly file: string | null; readonly index: number }, options: CompileOptions): { ok: true; rule: CompiledRule } | { ok: false; message: string } {
  let prefixes: PrefixPattern[] | undefined;
  if (rule.prefix !== undefined) {
    const expanded = expandPrefix(rule.prefix);
    if (!expanded.ok) return { ok: false, message: `rules[${where.index}]: ${expanded.message}` };
    prefixes = expanded.patterns;
  }
  const matches = matcherFor(rule, prefixes, options);
  const display = rule.pattern ?? JSON.stringify(rule.prefix);
  const patterns = rule.pattern !== undefined && ["read", "write", "external_directory"].includes(rule.kind) ? resolvedPatterns(rule.pattern, options) : undefined;
  const matcherIdentity = createHash("sha256").update(JSON.stringify({ rule, patterns })).digest("hex");
  // Codex: a rule's examples are unit tests, run as the file loads.
  const parsed: { example: string; subject: RuleSubject | undefined }[] = [...(rule.match ?? []), ...(rule.notMatch ?? [])].map((example) => ({
    example,
    subject: rule.kind === "shell" ? (shellExample(example) === undefined ? undefined : subjectFor("shell", example)) : subjectFor(rule.kind, example),
  }));
  const unparsable = parsed.find((entry) => entry.subject === undefined);
  if (unparsable) return { ok: false, message: `rules[${where.index}] (${display}): the example "${unparsable.example}" isn't a valid shell command` };
  const subjectOf = new Map(parsed.map((entry) => [entry.example, entry.subject]));
  const problem = checkExamples({
    match: rule.match ?? [],
    notMatch: rule.notMatch ?? [],
    matches: (example) => {
      const subject = subjectOf.get(example);
      return subject !== undefined && matches(subject);
    },
    render: (example) => example,
  });
  if (problem) {
    const message = problem.kind === "did_not_match" ? `doesn't match its example${problem.examples.length > 1 ? "s" : ""} ${problem.examples.map((example) => `"${example}"`).join(", ")}` : `matches "${problem.example}", which it lists under notMatch`;
    return { ok: false, message: `rules[${where.index}] (${rule.kind} ${display}) ${message}` };
  }
  return {
    ok: true,
    rule: { kind: rule.kind, decision: rule.decision, display, matcherIdentity, layer: where.source, file: where.file, index: where.index, ...(rule.reason === undefined ? {} : { reason: rule.reason }), matches },
  };
}

const brokenLayer = (input: { readonly source: LayerSource; readonly origin: LayerOrigin; readonly file: string | null }, message: string): CompiledLayer => ({ source: input.source, origin: input.origin, file: input.file, rules: [], defaults: {}, broken: message });

/** Compile one layer. Any problem (the file doesn't parse or validate, a rule's example fails) breaks the whole layer. */
export function compileLayer(input: LayerInput, options: CompileOptions = {}): { layer: CompiledLayer; problems: LoadProblem[] } {
  const where = { source: input.source, origin: input.origin ?? "mermaide", file: input.file };
  if ("error" in input) return { layer: brokenLayer(where, input.error), problems: [{ ...where, message: input.error }] };
  const parsed = PermissionsFile.safeParse(input.config);
  if (!parsed.success) {
    const message = parsed.error.issues.map((issue) => `${issue.path.join(".") || "file"}: ${issue.message}`).join("; ");
    return { layer: brokenLayer(where, message), problems: [{ ...where, message }] };
  }
  const rules: CompiledRule[] = [];
  const problems: LoadProblem[] = [];
  (parsed.data.rules ?? []).forEach((rule, index) => {
    const compiled = compileRule(rule, { ...where, index }, options);
    if (compiled.ok) rules.push(compiled.rule);
    else problems.push({ ...where, message: compiled.message });
  });
  if (problems.length > 0) return { layer: brokenLayer(where, problems.map((problem) => problem.message).join("; ")), problems };
  return { layer: { ...where, rules, defaults: { ...(parsed.data.defaults ?? {}) }, ...(parsed.data.reviewer === undefined ? {} : { reviewer: parsed.data.reviewer }), broken: null }, problems: [] };
}

/** Compile every layer, in precedence order (built-in, connector files as given, workspace, user). */
export function compilePolicy(inputs: readonly LayerInput[], options: CompileOptions = {}): { policy: CompiledPolicy; problems: LoadProblem[] } {
  const compiled = byRank(inputs).map((input) => compileLayer(input, options));
  return { policy: { layers: compiled.map((entry) => entry.layer) }, problems: compiled.flatMap((entry) => entry.problems) };
}

/** Replace one layer in place (after "always allow" wrote to its file), or add it at its rank. */
export function withLayer(policy: CompiledPolicy, layer: CompiledLayer): CompiledPolicy {
  // Each scope has one `.mermaide` file, so it's matched by scope alone (its path may be spelled another way); a connector's by its file.
  const same = (existing: CompiledLayer) => existing.source === layer.source && existing.origin === layer.origin && (layer.origin === "mermaide" || existing.file === layer.file);
  if (policy.layers.some(same)) return { layers: policy.layers.map((existing) => (same(existing) ? layer : existing)) };
  return { layers: byRank([...policy.layers, layer]) };
}

function lastMatch(layer: CompiledLayer, kind: PermissionKind, subject: RuleSubject): CompiledRule | undefined {
  for (let i = layer.rules.length - 1; i >= 0; i--) {
    const rule = layer.rules[i];
    if (rule && rule.kind === kind && rule.matches(subject)) return rule;
  }
  return undefined;
}

/**
 * The rule that decides a subject, if any: each layer's last match, the later layer winning,
 * and a config file's deny surviving the merge.
 */
export function decideByRules(policy: CompiledPolicy, kind: PermissionKind, subject: RuleSubject): CompiledRule | undefined {
  let verdict: CompiledRule | undefined;
  for (const layer of policy.layers) {
    const hit = lastMatch(layer, kind, subject);
    if (!hit) continue;
    if (hit.decision === "deny" && layer.source !== "builtin") return hit;
    verdict = hit;
  }
  return verdict;
}

/** The layered default for a kind: the later layer's, with a config file's deny surviving. */
export function defaultFor(policy: CompiledPolicy, kind: PermissionKind): { decision: Decision; source: LayerSource } {
  let decision: { decision: Decision; source: LayerSource } = { decision: "ask", source: "builtin" };
  for (const layer of policy.layers) {
    const value = layer.defaults[kind];
    if (value === undefined) continue;
    if (value === "deny" && layer.source !== "builtin") return { decision: value, source: layer.source };
    decision = { decision: value, source: layer.source };
  }
  return decision;
}

/** Broken layers, whose problems make every action that isn't denied ask. */
export const brokenLayers = (policy: CompiledPolicy): readonly CompiledLayer[] => policy.layers.filter((layer) => layer.broken !== null);

export { PERMISSION_KINDS };
