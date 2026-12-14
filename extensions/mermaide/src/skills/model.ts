import { SkillInventory, type EventEnvelope, type SkillRecord } from "@mermaide/protocol";
import type { CoreCall } from "../chat/store.ts";

type T = (message: string, ...args: (string | number)[]) => string;
export type SkillNode = { readonly kind: "pearls" } | { readonly kind: "pearl"; readonly key: string } | { readonly kind: "scope"; readonly scope: SkillRecord["scope"] } | { readonly kind: "skill"; readonly key: string } | { readonly kind: "reviews" } | { readonly kind: "review"; readonly id: string } | { readonly kind: "suggestions" } | { readonly kind: "suggestion"; readonly id: string };
export function describeSkillNode(node: SkillNode, inventory: SkillInventory | null, t: T): { id: string; label: string; description: string; tooltip: string; icon: string; collapsible: boolean } {
  const group = (label: string, icon: string) => ({ id: node.kind === "scope" ? `scope:${node.scope}` : node.kind, label, description: "", tooltip: label, icon, collapsible: true });
  if (node.kind === "scope") return group(node.scope === "workspace" ? t("Workspace") : node.scope === "user" ? t("User") : t("Pearls"), "folder");
  if (node.kind === "pearls") return group(t("Pearl bundles"), "package");
  if (node.kind === "pearl") { const pearl = inventory?.pearls?.find(item => item.key === node.key); return { id: `pearl:${node.key}`, label: pearl?.name ?? node.key, description: pearl?.status ?? "", tooltip: pearl ? [pearl.description, pearl.format, pearl.scope, pearl.source.location, pearl.source.revision ?? ""].join("\n") : node.key, icon: pearl?.status === "quarantined" ? "warning" : "package", collapsible: false }; }
  if (node.kind === "reviews") return group(t("Agent config reviews"), "shield");
  if (node.kind === "suggestions") return group(t("Stack suggestions"), "lightbulb");
  if (node.kind === "skill") {
    const skill = inventory?.skills.find((item) => item.key === node.key);
    return { id: node.key, label: skill?.name ?? node.key, description: skill ? `${skill.status} · ${skill.activation.mode}` : "", tooltip: skill ? [skill.description, `${skill.scope} · ${skill.status}`, `${t("Origin")}: ${skill.source.kind}`, `${t("Source")}: ${skill.source.location}`, `${t("Ref")}: ${skill.source.ref ?? t("None")}`, `${t("Resolved revision")}: ${skill.source.revision ?? t("Not versioned")}`, `${t("Content SHA-256")}: ${skill.source.sha256}`, `${t("Activation")}: ${skill.activation.mode}`, skill.activation.reason ?? "", ...skill.warnings].filter(Boolean).join("\n") : node.key, icon: skill?.status === "quarantined" || skill?.status === "conflict" ? "warning" : skill?.status === "disabled" ? "circle-slash" : "book", collapsible: false };
  }
  if (node.kind === "review") { const review = inventory?.reviews.find((item) => item.id === node.id); return { id: `review:${node.id}`, label: review?.source.path ?? node.id, description: review?.status ?? "", tooltip: review ? `${review.scope} · ${review.kind} · ${review.status}\n${review.findings.map((finding) => `${finding.severity}: ${finding.message}`).join("\n")}` : node.id, icon: "shield", collapsible: false }; }
  const suggestion = inventory?.suggestions.find((item) => item.id === node.id);
  return { id: `suggestion:${node.id}`, label: suggestion?.name ?? node.id, description: suggestion?.stack.join(", ") ?? "", tooltip: suggestion ? `${suggestion.description}\n${suggestion.reason}` : node.id, icon: "lightbulb", collapsible: false };
}
export class SkillsModel {
  #inventory: SkillInventory | null = null;
  #error: string | null = null;
  #generation = 0;
  readonly #listeners = new Set<() => void>();
  constructor(readonly options: { readonly call: CoreCall }) {}
  get inventory(): SkillInventory | null { return this.#inventory; }
  get error(): string | null { return this.#error; }
  onChange(listener: () => void): () => void { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
  async refresh(): Promise<void> {
    const mine = ++this.#generation;
    const result = await this.options.call("listSkills", {});
    if (mine !== this.#generation) return;
    const parsed = result.ok ? SkillInventory.safeParse(result.value) : undefined;
    if (parsed?.success) { this.#inventory = parsed.data; this.#error = null; }
    else this.#error = result.ok ? "The Core returned an invalid Skills inventory." : result.error.message;
    for (const listener of this.#listeners) listener();
  }
  roots(): SkillNode[] {
    if (!this.#inventory) return [];
    const scopes = (["workspace", "user", "pearl"] as const).filter((scope) => scope === "workspace" || this.#inventory!.skills.some((skill) => skill.scope === scope)).map((scope): SkillNode => ({ kind: "scope", scope }));
    return [...scopes, ...(this.#inventory.pearls ? [{ kind: "pearls" as const }] : []), { kind: "reviews" }, { kind: "suggestions" }];
  }
  children(node: SkillNode): SkillNode[] {
    if (!this.#inventory) return [];
    if (node.kind === "pearls") return (this.#inventory.pearls ?? []).map(pearl => ({ kind: "pearl", key: pearl.key }));
    if (node.kind === "scope") return this.#inventory.skills.filter((skill) => skill.scope === node.scope).map((skill) => ({ kind: "skill", key: skill.key }));
    if (node.kind === "reviews") return this.#inventory.reviews.map((review) => ({ kind: "review", id: review.id }));
    if (node.kind === "suggestions") return this.#inventory.suggestions.map((suggestion) => ({ kind: "suggestion", id: suggestion.id }));
    return [];
  }
  handle(event: EventEnvelope): void { if (["mermaide.skills", "config.changed", "config.quarantined"].includes(event.type)) void this.refresh(); }
  dispose(): void { this.#generation++; this.#listeners.clear(); }
}
