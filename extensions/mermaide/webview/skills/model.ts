import { PrepareSkillUpdate, SkillSourceRequest, type SkillActivation, type SkillRecord, type PearlRecord } from "@mermaide/protocol";

export interface SkillsInitial { readonly kind?: "skill" | "pearl"; readonly key?: string; readonly source?: NonNullable<PrepareSkillUpdate["source"]>; readonly section?: "reviews" }

export interface SkillDraft {
  readonly kind?: "skill" | "pearl";
  readonly operation: PrepareSkillUpdate["operation"];
  readonly key: string;
  readonly sourceKind: "folder" | "repository" | "registry";
  readonly location: string;
  readonly ref: string;
  readonly subpath: string;
  readonly scope: "workspace" | "user";
  readonly mode: SkillActivation["mode"];
  readonly patterns: string;
  readonly restoreVersion: string;
  readonly reviewId: string;
  readonly connector: string;
  readonly replaceManual: boolean;
}
export function parseSkillsInitial(value: unknown): SkillsInitial | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const kind = "kind" in value && (value.kind === "pearl" || value.kind === "skill") ? value.kind : undefined;
  const key = "key" in value && typeof value.key === "string" && value.key.length <= 4096 ? value.key : undefined;
  const source = SkillSourceRequest.safeParse("source" in value ? value.source : undefined);
  const section = "section" in value && value.section === "reviews" ? "reviews" as const : undefined;
  return { ...(kind ? { kind } : {}), ...(key ? { key } : {}), ...(source.success ? { source: source.data } : {}), ...(section ? { section } : {}) };
}
export const emptyDraft = (): SkillDraft => ({ operation: "install", key: "", sourceKind: "folder", location: "", ref: "", subpath: "", scope: "workspace", mode: "manual", patterns: "", restoreVersion: "", reviewId: "", connector: "", replaceManual: false });
export function skillDraft(skill: SkillRecord): SkillDraft {
  const kind = skill.source.kind;
  return { ...emptyDraft(), operation: "update", key: skill.key, sourceKind: kind === "repository" || kind === "registry" ? kind : "folder", location: skill.source.location, ref: skill.source.ref ?? "", scope: skill.scope === "user" ? "user" : "workspace", mode: skill.activation.mode, patterns: skill.activation.patterns.join("\n") };
}
export function pearlDraft(pearl: PearlRecord): SkillDraft {
  return { ...emptyDraft(), kind: "pearl", operation: "update", key: pearl.key, sourceKind: pearl.source.kind === "repository" || pearl.source.kind === "registry" ? pearl.source.kind : "folder", location: pearl.source.location, ref: pearl.source.ref ?? "", subpath: pearl.source.subpath ?? "", scope: pearl.scope, mode: pearl.activation.mode };
}
export function prepareDraft(draft: SkillDraft): PrepareSkillUpdate {
  const operation = draft.operation;
  if (operation === "review" || operation === "revert") return PrepareSkillUpdate.parse({ operation, reviewId: draft.reviewId.trim() });
  if (operation === "restore") return PrepareSkillUpdate.parse({ ...(draft.kind === "pearl" ? { kind: "pearl" } : {}), operation, key: draft.key, restoreVersion: draft.restoreVersion.trim() });
  if (operation === "export") return PrepareSkillUpdate.parse({ operation, ...(draft.key ? { key: draft.key } : {}), connector: draft.connector.trim() });
  return PrepareSkillUpdate.parse({ ...(draft.kind === "pearl" ? { kind: "pearl" } : {}), operation, ...(draft.key ? { key: draft.key } : {}), ...(operation === "install" ? { scope: draft.scope } : {}), activation: { mode: draft.mode, patterns: draft.mode === "fileMatch" ? draft.patterns.split(/[\n,]/).map((pattern) => pattern.trim()).filter(Boolean) : [], reason: null }, ...(draft.location.trim() ? { source: { kind: draft.sourceKind, location: draft.location.trim(), ...(draft.ref.trim() ? { ref: draft.ref.trim() } : {}), ...(draft.subpath.trim() ? { subpath: draft.subpath.trim() } : {}) } } : {}), ...(draft.replaceManual ? { replaceManual: true } : {}) });
}
export function requestDraft(input: PrepareSkillUpdate, previous: SkillDraft): SkillDraft {
  return { ...previous, ...(input.kind ? { kind: input.kind } : {}), operation: input.operation, key: input.key ?? previous.key, scope: input.scope ?? previous.scope, sourceKind: input.source?.kind ?? previous.sourceKind, location: input.source?.location ?? previous.location, ref: input.source?.ref ?? previous.ref, subpath: input.source?.subpath ?? previous.subpath, mode: input.activation?.mode ?? previous.mode, patterns: input.activation?.patterns.join("\n") ?? previous.patterns, restoreVersion: input.restoreVersion ?? "", reviewId: input.reviewId ?? "", connector: input.connector ?? "", replaceManual: input.replaceManual ?? false };
}
