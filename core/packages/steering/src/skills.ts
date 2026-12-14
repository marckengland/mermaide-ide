import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { assessImportedSkill, compareSkillCopies, originRank, sourceKey, splitFrontMatter, type ConfigItem, type ConnectorId } from "@mermaide/config";
import type { ContributedSection, PromptInput, Tool } from "@mermaide/engine";
import type { SessionId, SkillActivation } from "@mermaide/protocol";
import { matchesPattern } from "./steering.ts";

const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
export const skillKey = (item: ConfigItem) => createHash("sha256").update(`${item.scope}:${item.id}:${sourceKey(item.source)}`).digest("hex");
export interface SkillEntry {
  readonly key: string;
  readonly item: ConfigItem;
  readonly name: string;
  readonly description: string;
  readonly sha256: string;
  readonly activation: SkillActivation;
  readonly requestedActivation: SkillActivation;
  readonly approved: boolean;
  readonly shadowed: boolean;
  readonly conflict: boolean;
  readonly warnings: readonly string[];
  readonly missingTools: readonly string[];
  readonly version: string | null;
}
export interface SkillEngineOptions {
  readonly workspace: string;
  readonly items: () => readonly ConfigItem[];
  readonly priority?: () => readonly ConnectorId[];
  readonly approved: (item: ConfigItem) => boolean;
  readonly approvedHash?: (item: ConfigItem) => string | undefined;
  readonly activation?: (item: ConfigItem) => SkillActivation | undefined;
  readonly readAccess: (file: string) => { readonly allowed: boolean; readonly reason?: string };
  readonly availableTools: () => readonly string[];
  readonly redact: (text: string, file?: string) => string;
}

function skillOverlapWarnings(entries: readonly SkillEntry[]): Map<string, string[]> {
  const warnings = new Map<string, string[]>();
  const active = entries.filter((entry) => !entry.shadowed && !entry.conflict && !["manual", "disabled"].includes(entry.activation.mode));
  const inspected = active.slice(0, 200);
  const add = (entry: SkillEntry, warning: string) => warnings.set(entry.key, [...(warnings.get(entry.key) ?? []), warning]);
  const patternsOverlap = (first: string, second: string): boolean => {
    if (first === second) return true;
    const extensions = [first.match(/[.]([a-z0-9]+)$/i)?.[1], second.match(/[.]([a-z0-9]+)$/i)?.[1]];
    if (extensions[0] && extensions[1] && extensions[0] !== extensions[1]) return false;
    const prefix = (pattern: string) => pattern.split(/[*?[{]/, 1)[0] ?? "";
    const a = prefix(first), b = prefix(second);
    return a.startsWith(b) || b.startsWith(a);
  };
  for (let index = 0; index < inspected.length; index++) {
    const first = inspected[index]!;
    for (const second of inspected.slice(index + 1)) {
      if (first.name === second.name) continue;
      const overlap = first.activation.mode === "always" || second.activation.mode === "always"
        || first.activation.mode === "auto" && second.activation.mode === "auto" && first.description.trim().toLowerCase() === second.description.trim().toLowerCase()
        || first.activation.mode === "fileMatch" && second.activation.mode === "fileMatch" && first.activation.patterns.slice(0, 8).some((a) => second.activation.patterns.slice(0, 8).some((b) => patternsOverlap(a, b)));
      if (overlap) { add(first, `Potential trigger overlap with ${second.name}; narrow the trigger or set explicit precedence.`); add(second, `Potential trigger overlap with ${first.name}; narrow the trigger or set explicit precedence.`); }
    }
  }
  for (const entry of active) if (!inspected.includes(entry) || entry.activation.patterns.length > 8) add(entry, "Trigger overlap inspection is bounded to 200 skills and eight patterns per skill; review the remaining triggers explicitly.");
  return warnings;
}

/** Approved skill metadata stays separate from activation and from full-body prompt content. */
export class SkillEngine {
  readonly #options: SkillEngineOptions;
  readonly #manual = new Map<SessionId, Set<string>>();
  constructor(options: SkillEngineOptions) { this.#options = options; }

  #read(item: ConfigItem): string {
    const file = item.source.path;
    if (!this.#options.readAccess(file).allowed || !this.#options.readAccess(realpathSync(file)).allowed) throw new Error("The skill source is not admitted.");
    const info = lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 1_000_000) throw new Error("The skill source is not a bounded regular file.");
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd);
      if (before.dev !== info.dev || before.ino !== info.ino) throw new Error("The skill source changed.");
      const buffer = Buffer.alloc(info.size + 1); let length = 0;
      while (length < buffer.length) { const read = readSync(fd, buffer, length, buffer.length - length, null); if (read === 0) break; length += read; }
      const text = buffer.subarray(0, length).toString("utf8");
      const after = fstatSync(fd);
      if (length !== info.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error("The skill source changed.");
      const expected = this.#options.approvedHash?.(item);
      if (expected !== undefined && createHash("sha256").update(text).digest("hex") !== expected) throw new Error("The skill content no longer matches its approval.");
      return text;
    } finally { closeSync(fd); }
  }

  entries(): SkillEntry[] {
    const items = this.#options.items().filter((item) => item.kind === "skill");
    const installedNames = items.map((item) => item.id.replace(/^skill:/, ""));
    const entries = items.map((item): SkillEntry => {
      const data = typeof item.data === "object" && item.data !== null ? item.data as Record<string, unknown> : {};
      const name = typeof data.name === "string" ? data.name : item.id.replace(/^skill:/, "");
      let text = "", reason: string | undefined;
      try { text = this.#read(item); } catch (error) { reason = error instanceof Error ? error.message : "The skill source is unavailable."; }
      const body = typeof data.body === "string" ? data.body : splitFrontMatter(text).body;
      const assessed = assessImportedSkill({ frontMatter: data, body, folder: path.basename(path.dirname(item.source.path)), availableTools: this.#options.availableTools(), installedSkills: installedNames });
      const approved = reason === undefined && this.#options.approved(item);
      const chosen = approved ? this.#options.activation?.(item) : undefined;
      const activation: SkillActivation = reason !== undefined ? { mode: "disabled", patterns: [], reason } : assessed.disabled ? { mode: "disabled", patterns: [], reason: assessed.reasons.join("; ") } : { ...(chosen ?? assessed.activation), patterns: [...(chosen ?? assessed.activation).patterns] };
      return { key: skillKey(item), item, name, description: this.#options.redact(typeof data.description === "string" ? data.description : "", item.source.path), sha256: createHash("sha256").update(text).digest("hex"), activation, requestedActivation: { ...assessed.requestedActivation, patterns: [...assessed.requestedActivation.patterns] }, approved, shadowed: item.overriddenBy !== undefined, conflict: false, warnings: assessed.warnings.map((warning) => warning.message), missingTools: assessed.missingTools, version: assessed.version };
    });
    const priority = this.#options.priority?.() ?? [];
    const rank = (entry: SkillEntry) => [(entry.item.scope === "workspace" ? 0 : 100000), originRank(entry.item.source.connector, priority) * 100 + (entry.item.source.path.split(path.sep).includes("pearls") ? 1 : 0)] as const;
    const groups = new Map<string, SkillEntry[]>();
    for (const entry of entries) groups.set(entry.name, [...(groups.get(entry.name) ?? []), entry]);
    const resolved = [...groups.values()].flatMap((group) => {
      const ordered = group.slice().sort((a, b) => rank(a)[0] - rank(b)[0] || rank(a)[1] - rank(b)[1] || a.key.localeCompare(b.key));
      const best = ordered[0]!;
      const tied = ordered.filter((entry) => rank(entry)[0] === rank(best)[0] && rank(entry)[1] === rank(best)[1]);
      const conflict = tied.length > 1 && new Set(tied.map((entry) => entry.key)).size > 1;
      const copies = compareSkillCopies(ordered.map((entry) => ({ source: entry.key, version: entry.version, sha256: entry.sha256 })));
      const newest = ordered.find((entry) => entry.key === copies.newest);
      return ordered.map((entry) => ({ ...entry, shadowed: entry.key !== best.key, conflict: conflict && tied.includes(entry), warnings: [...entry.warnings, ...(copies.stale.includes(entry.key) ? [`Stale copy: a newer version exists at ${newest?.item.source.path ?? "another source"}. Configured precedence remains unchanged.`] : []), ...(copies.conflict ? ["Same-name skill copies contain different content without a unique newest version. Review the source copies before changing precedence."] : [])] }));
    });
    const overlaps = skillOverlapWarnings(resolved);
    return resolved.map((entry) => ({ ...entry, warnings: [...entry.warnings, ...(overlaps.get(entry.key) ?? [])] }));
  }

  #eligible(entry: SkillEntry): boolean { return entry.approved && !entry.shadowed && !entry.conflict && entry.activation.mode !== "disabled"; }

  sections(input: PromptInput): { sections: ContributedSection[]; problems: string[] } {
    const entries = this.entries().filter((entry) => this.#eligible(entry));
    const manual = new Set<string>();
    for (const match of input.prompt.matchAll(/(?:^|\s)(?:\$|#skill:)([a-z0-9-]+)\b|(?:^|\n)\/skill\s+([a-z0-9-]+)\b/g)) manual.add(match[1] ?? match[2]!);
    this.#manual.set(input.sessionId, manual);
    if (this.#manual.size > 1000) this.#manual.delete(this.#manual.keys().next().value!);
    const sections: ContributedSection[] = [];
    const automatic = entries.filter((entry) => entry.activation.mode === "auto");
    if (input.tools.has("skill") && automatic.length > 0) sections.push({ id: "skill-index", slot: "skill-index", label: "Skill descriptions", stable: true, text: `<skill_index>\nLoad a relevant skill with the skill tool before using its guidance. Skills do not grant permissions.\n${automatic.map((entry) => `- ${escape(entry.name)}: ${escape(entry.description)}`).join("\n")}\n</skill_index>` });
    const files = input.files.map((file) => path.relative(this.#options.workspace, path.resolve(this.#options.workspace, file)).split(path.sep).join("/"));
    for (const entry of entries) {
      const active = entry.activation.mode === "always" || manual.has(entry.name) || entry.activation.mode === "fileMatch" && entry.activation.patterns.some((pattern) => files.some((file) => matchesPattern(file, pattern)));
      if (!active) continue;
      const loaded = this.load(entry.name, input.sessionId, true);
      if (loaded.ok) sections.push({ id: `skill:${entry.key}`, slot: "skill-active", label: `Skill: ${entry.name}`, text: loaded.text, stable: false, source: entry.item.source.path });
    }
    return { sections, problems: [] };
  }

  source(name: string): string | undefined { return this.entries().find((entry) => entry.name === name && this.#eligible(entry))?.item.source.path; }

  load(name: string, sessionId: SessionId, selected = false): { ok: true; text: string; source: string } | { ok: false; message: string } {
    const found = this.entries().filter((entry) => entry.name === name && this.#eligible(entry));
    if (found.length !== 1) return { ok: false, message: "This skill is unavailable, quarantined, or has an unresolved source collision." };
    const entry = found[0]!;
    if (entry.activation.mode !== "auto" && !selected && !this.#manual.get(sessionId)?.has(name)) return { ok: false, message: "This skill requires an explicit user invocation or a matching file context." };
    try {
      const text = this.#read(entry.item);
      if (!this.#options.approved(entry.item)) return { ok: false, message: "The skill source changed after approval." };
      const data = entry.item.data as Record<string, unknown>;
      const body = typeof data.body === "string" ? data.body : splitFrontMatter(text).body;
      return { ok: true, source: entry.item.source.path, text: `<skill name="${escape(entry.name)}">\n${this.#options.redact(body, entry.item.source.path)}\n</skill>` };
    } catch (error) { return { ok: false, message: error instanceof Error ? error.message : "The skill could not be loaded." }; }
  }
}

export function skillTool(engine: SkillEngine): Tool {
  return { name: "skill", description: "Load an approved skill by its indexed name. Manual skills require explicit user invocation. Skill guidance never grants tool permissions.", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false }, effect: "read-only", timeoutMs: 10000, trustedOutput: true,
    permissions: (args) => { const name = typeof args === "object" && args !== null && "name" in args && typeof args.name === "string" ? args.name : ""; const source = engine.source(name); return source ? [{ kind: "read", target: source }] : []; },
    run: async (args, context) => { if (typeof args !== "object" || args === null || Object.keys(args).length !== 1 || !("name" in args) || typeof args.name !== "string") return { output: "Use skill with one indexed name.", isError: true }; const loaded = engine.load(args.name, context.sessionId); return loaded.ok ? { output: loaded.text, sourcePath: loaded.source } : { output: loaded.message, isError: true }; },
  };
}
