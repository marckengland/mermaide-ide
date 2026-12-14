import path from "node:path";
import { canonicalPath, defaultFor, relativeInside, type PolicyEngine } from "@mermaide/policy";
import { policyReadAccess, type ReadAccess } from "@mermaide/steering";
import type { ConfigItem } from "@mermaide/config";

/** Reviewing exact user guidance authorizes its host read, without granting model file access. */
export function approvedConfigReadAccess(input: {
  readonly policy: PolicyEngine;
  readonly gate: { observedItems(): readonly ConfigItem[]; isApproved(item: ConfigItem): boolean };
  readonly inspectionRead: (file: string) => { readonly allowed: boolean; readonly reason?: string };
}): (file: string) => ReadAccess {
  const ordinary = policyReadAccess({ policy: input.policy });
  return (file) => {
    const inspected = input.inspectionRead(file);
    if (!inspected.allowed) return { allowed: false, reason: inspected.reason ?? "The instruction source is excluded or protected." };
    const result = ordinary(file); if (result.allowed) return result;
    const verdict = input.policy.evaluate({ kind: "read", target: file });
    if (verdict.decision !== "ask" || verdict.source !== "default" || verdict.suggestions.length === 0 || verdict.suggestions.some((suggestion) => suggestion.kind !== "external_directory") || defaultFor(input.policy.policy, "external_directory").source !== "builtin") return result;
    const allowed = input.gate.observedItems().some((item) => ["skill", "steering", "instructions", "agent", "pearl", "command"].includes(item.kind) && (canonicalPath(item.source.path) === canonicalPath(file) || ["skill", "pearl"].includes(item.kind) && relativeInside(item.kind === "pearl" && path.basename(path.dirname(item.source.path)) === ".claude-plugin" && path.basename(item.source.path) === "plugin.json" ? path.dirname(path.dirname(item.source.path)) : path.dirname(item.source.path), file) !== undefined) && input.gate.isApproved(item));
    return allowed ? { allowed: true } : result;
  };
}
