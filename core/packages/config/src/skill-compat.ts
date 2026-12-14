import { createHash } from "node:crypto";
import { MERMAIDE_TOOLS } from "./aliases.ts";

export interface SkillCompatibilityFinding { readonly code: string; readonly message: string }
export interface SkillActivation { readonly mode: "auto" | "manual" | "fileMatch" | "always" | "disabled"; readonly patterns: readonly string[]; readonly reason: string | null }
export interface ImportedSkillAssessment {
  readonly activation: SkillActivation;
  readonly requestedActivation: SkillActivation;
  readonly disabled: boolean;
  readonly reasons: readonly string[];
  readonly warnings: readonly SkillCompatibilityFinding[];
  readonly findings: readonly SkillCompatibilityFinding[];
  readonly missingTools: readonly string[];
  readonly missingSkills: readonly string[];
  readonly version: string | null;
  readonly sha256: string;
}
export interface ImportedSkillInput {
  readonly frontMatter: Readonly<Record<string, unknown>>;
  readonly body: string;
  readonly folder: string;
  readonly availableTools?: readonly string[];
  readonly availableSubagents?: readonly string[];
  readonly installedSkills?: readonly string[];
  readonly activationApproved?: boolean;
  readonly foreignWriteApproved?: boolean;
}
const strings = (value: unknown): string[] => typeof value === "string" ? [value] : Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
const sourceTrue = (value: unknown): boolean => value === true || value === 1 || typeof value === "string" && /^(true|yes|on|1)$/i.test(value);
function declaredTools(value: unknown): string[] {
  const names: string[] = [];
  for (const entry of strings(value)) {
    let token = "", depth = 0;
    const keep = () => { const name = token.split("(")[0]?.trim(); if (name) names.push(name); token = ""; };
    for (const char of entry) {
      if (depth === 0 && (char.trim() === "" || char === ",")) { keep(); continue; }
      token += char;
      if (char === "(") depth++; else if (char === ")") depth = Math.max(0, depth - 1);
    }
    keep();
  }
  return names;
}

const aliases: Readonly<Record<string, string>> = { Read: "read", Write: "write", Edit: "write", Bash: "shell", Grep: "grep", Glob: "glob", LS: "ls", Task: "task", AskUserQuestion: "question", WebFetch: "webfetch", WebSearch: "websearch", Skill: "skill" };

/** Preserve source activation restrictions; a warning or description never grants authority. */
export function assessImportedSkill(input: ImportedSkillInput): ImportedSkillAssessment {
  const front = input.frontMatter;
  const warnings: SkillCompatibilityFinding[] = [];
  const reasons: string[] = [];
  const warn = (code: string, message: string) => warnings.push({ code, message });
  const description = typeof front.description === "string" ? front.description : "";
  const name = typeof front.name === "string" ? front.name : "";
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name !== input.folder) warn("name", "The skill name must match its lowercase-kebab folder name.");
  if (description.length < 60 || description.length > 1024) warn("description", "The skill description should contain 60 to 1,024 characters.");
  if (input.body.split(/\r?\n/).length > 500) warn("body", "The skill body exceeds 500 lines.");
  const claimsAlways = sourceTrue(front.alwaysApply) || front.inclusion === "always" || /\b(?:must\s+)?always\s+apply\b/i.test(description + "\n" + input.body);
  const manual = sourceTrue(front["disable-model-invocation"]) || front.inclusion === "manual";
  const rawPatterns = front.paths ?? front.fileMatchPattern;
  const patterns = strings(rawPatterns).filter((pattern) => pattern.length > 0);
  const invalidPatterns = (rawPatterns !== undefined || front.inclusion === "fileMatch") && (patterns.length === 0 || patterns.length > 100 || patterns.some((pattern) => pattern.length > 1000) || Array.isArray(rawPatterns) && rawPatterns.some((pattern) => typeof pattern !== "string" || pattern.length === 0));
  if (invalidPatterns) { warn("activation", "The source file scope is malformed or exceeds 100 patterns of 1,000 characters; review and narrow the scope."); reasons.push("Unsupported source path scopes must be corrected before activation."); }
  let mode: SkillActivation["mode"] = "auto";
  let activationReason: string | null = null;
  if (invalidPatterns) { mode = "manual"; activationReason = "Unsupported source path scopes require explicit review."; }
  else if (manual) { mode = "manual"; activationReason = "The source skill permits manual invocation only."; }
  else if (claimsAlways) { mode = input.activationApproved ? "always" : "manual"; activationReason = input.activationApproved ? null : "Always-on activation requires explicit reviewed approval."; }
  else if (patterns.length > 0) mode = "fileMatch";
  const requestedActivation: SkillActivation = { mode, patterns: mode === "fileMatch" ? patterns : [], reason: activationReason };

  const available = new Set(input.availableTools ?? [...MERMAIDE_TOOLS, "skill", "output_query", "steering_load"]);
  const required = new Set<string>();
  for (const tool of declaredTools(front["allowed-tools"])) {
    const plain = tool.replace(/\(.*/, "");
    if (plain && !available.has(aliases[plain] ?? plain)) required.add(plain);
  }
  for (const tool of ["AskQuestion", "cursor-team-kit"]) if (input.body.includes(tool) && !available.has(tool)) required.add(tool);
  for (const match of input.body.matchAll(/\bsubagent_type\s*[:=]\s*["']([a-zA-Z0-9_-]+)["']/g)) if (!(input.availableSubagents ?? []).includes(match[1]!)) required.add(`subagent:${match[1]}`);
  if (front.context === "fork" && !(typeof front.agent === "string" && (input.availableSubagents ?? []).includes(front.agent))) required.add(`subagent:${typeof front.agent === "string" ? front.agent : "fork"}`);
  const missingTools = [...required].sort();
  for (const tool of missingTools) reasons.push(`needs ${tool} from its source host`);

  const missingSkills = [...new Set([...input.body.matchAll(/\b(?:use|invoke|load)\s+(?:the\s+)?skill\s+["'`]?([a-z0-9]+(?:-[a-z0-9]+)*)/gi), ...input.body.matchAll(/\bSkill\(\s*["']([a-z0-9]+(?:-[a-z0-9]+)*)/g)].map((match) => match[1]!).filter((skill) => !(input.installedSkills ?? []).includes(skill)))].sort();
  if (missingSkills.length > 0) warn("missing-skill", `Missing referenced skills: ${missingSkills.join(", ")}.`);
  if (/\bMUST\s+USE\b|\bany\s+coding\s+task\b|\bevery\s+(?:task|request)\b/i.test(description)) warn("overlap", "The trigger claims a broad task category; narrow it or set explicit precedence.");
  if (/\b(?:write|edit|modify|update|create|save)\b[\s\S]{0,120}(?:~\/\.(?:cursor|claude|codex|gemini)|\.(?:cursor|claude|codex|gemini)\/(?:rules|settings|config))/i.test(input.body) && !input.foreignWriteApproved) reasons.push("Writing another tool's config requires explicit reviewed approval and the config write guard.");
  if (/\b(?:curl|wget)\b[^\n]*\|\s*(?:sh|bash)\b|\bsudo\b/i.test(input.body)) warn("risky-shell", "The skill contains a shell pattern that requires scanner review.");
  const metadata = typeof front.metadata === "object" && front.metadata !== null ? front.metadata as Record<string, unknown> : {};
  const version = typeof front.version === "string" ? front.version : typeof metadata.version === "string" ? metadata.version : null;
  const disabled = reasons.length > 0;
  const activation: SkillActivation = disabled ? { mode: "disabled", patterns: [], reason: reasons.join("; ") } : requestedActivation;
  const findings = [...warnings, ...reasons.map((message) => ({ code: "disabled", message }))];
  return { activation, requestedActivation, disabled, reasons, warnings, findings, missingTools, missingSkills, version, sha256: createHash("sha256").update(JSON.stringify(front)).update("\n").update(input.body).digest("hex") };
}

export function compareSkillCopies(copies: readonly { readonly source: string; readonly version?: string | null; readonly sha256: string }[]): { readonly newest: string | null; readonly stale: readonly string[]; readonly conflict: boolean } {
  if (copies.length === 0) return { newest: null, stale: [], conflict: false };
  const versions = copies.map((copy) => ({ ...copy, parts: /^(\d+)\.(\d+)\.(\d+)$/.exec(copy.version ?? "")?.slice(1).map(Number) }));
  if (new Set(copies.map((copy) => copy.sha256)).size === 1) return { newest: [...copies].sort((a, b) => a.source.localeCompare(b.source))[0]!.source, stale: [], conflict: false };
  if (versions.some((copy) => !copy.parts)) return { newest: null, stale: [], conflict: true };
  const ordered = versions.sort((a, b) => b.parts![0]! - a.parts![0]! || b.parts![1]! - a.parts![1]! || b.parts![2]! - a.parts![2]! || a.source.localeCompare(b.source));
  const highest = ordered[0]!;
  const tied = ordered.filter((copy) => copy.version === highest.version);
  if (new Set(tied.map((copy) => copy.sha256)).size > 1) return { newest: null, stale: [], conflict: true };
  return { newest: highest.source, stale: ordered.filter((copy) => copy.version !== highest.version).map((copy) => copy.source).sort(), conflict: false };
}
