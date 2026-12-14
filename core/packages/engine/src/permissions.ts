// The permission policy for tool calls (R10.1–R10.2): `@mermaide/policy` behind the engine's
// `ToolPolicy`. Each call is checked through the actions its tool declares, and the strictest
// verdict wins. "Always allow" answers go back to the policy, which writes the rules. Shell
// commands are also checked against the untrusted text the session has seen (R10.11).
import { err, ok } from "@mermaide/protocol";
import type { PolicyEngine, PolicyVerdict } from "@mermaide/policy";
import type { PolicyOutcome, ToolAction, ToolPolicy } from "./turn/tools.ts";

const RANK = { allow: 0, ask: 1, deny: 2 } as const;

/** One verdict for all of a call's actions: the strictest decides, and an ask keeps every rule a save needs. */
function combine(verdicts: readonly PolicyVerdict[]): PolicyOutcome {
  const worst = verdicts.reduce<PolicyVerdict | undefined>((current, verdict) => (current === undefined || RANK[verdict.decision] > RANK[current.decision] ? verdict : current), undefined);
  if (!worst) return { decision: "allow" };
  if (worst.decision !== "ask") return { decision: worst.decision, reason: worst.reason };
  const asks = verdicts.filter((verdict) => verdict.decision === "ask");
  // "Always allow" is offered only when saving rules would settle every part that asks.
  const settleable = asks.every((verdict) => verdict.suggestions.length > 0);
  const rules = settleable ? asks.flatMap((verdict) => verdict.suggestions).filter((rule, index, all) => all.findIndex((other) => other.kind === rule.kind && other.pattern === rule.pattern) === index) : [];
  return { decision: "ask", reason: [...new Set(asks.map((verdict) => verdict.reason))].join(" "), alwaysAllow: rules };
}

export function policyToolPolicy(policy: PolicyEngine): ToolPolicy {
  return {
    admissionIdentity: () => policy.policy,
    decide({ name, effect, actions, untrusted, agentLayers }) {
      const scoped = agentLayers?.reduce((current, layer) => current.scoped(layer), policy) ?? policy;
      if (actions === undefined) {
        // A tool that doesn't say what it touches: read-only runs, anything else needs the user.
        return effect === "read-only" ? { decision: "allow" } : { decision: "ask", reason: `The ${name} tool doesn't say what it changes, so it needs approval.` };
      }
      return combine(actions.map((action: ToolAction) => scoped.evaluate(action.kind === "shell" && untrusted ? { ...action, untrusted: untrusted() } : action)));
    },
    remember({ scope, rules }) {
      const saved = policy.remember({ scope, rules });
      return saved.ok ? ok(undefined) : err(saved.message);
    },
  };
}
