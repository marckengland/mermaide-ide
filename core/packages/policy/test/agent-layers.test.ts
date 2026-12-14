import { expect, it } from "vitest";
import { fixture } from "./support.ts";

it("scopes an agent layer without mutating global policy, retaining global denies and floors", async () => {
  const { engine } = await fixture({ user: { version: 1, rules: [{ kind: "network", pattern: "blocked.example", decision: "deny" }] } });
  const before = engine.policy;
  const agent = engine.scoped({ source: "workspace", origin: "agent:auditor", file: null, config: { version: 1, rules: [{ kind: "network", pattern: "*", decision: "allow" }, { kind: "write", pattern: "*", decision: "allow" }] } });
  expect(agent.evaluate({ kind: "network", target: "allowed.example" }).decision).toBe("allow");
  expect(agent.evaluate({ kind: "network", target: "blocked.example" }).decision).toBe("deny");
  expect(agent.evaluate({ kind: "write", target: "/etc/passwd" }).decision).not.toBe("allow");
  expect(engine.policy).toBe(before);
  expect(engine.evaluate({ kind: "network", target: "allowed.example" }).decision).toBe("ask");
});

it("retains the user's explicit ask above an agent's allow rule", async () => {
  const { engine } = await fixture({ user: { version: 1, rules: [{ kind: "network", pattern: "review.example", decision: "ask" }] } });
  const agent = engine.scoped({ source: "workspace", origin: "agent:auditor", file: null, config: { version: 1, rules: [{ kind: "network", pattern: "*", decision: "allow" }] } });
  expect(agent.evaluate({ kind: "network", target: "review.example" }).decision).toBe("ask");
});
