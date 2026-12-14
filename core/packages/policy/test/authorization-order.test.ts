// Copyright (c) 2024-2025 DeepSeek-TUI Contributors
// SPDX-License-Identifier: MIT
// Ported from: Hmbown/Codewhale@5765d80278f7184d187fa6682ba96b403a006523 crates/execpolicy/tests/authorization_order.rs
//
// Modified by the Mermaide contributors: the `authorization_order_contract_matches_documented_precedence`
// cases against Mermaide's layers. Where Mermaide's documented order differs from Codewhale's, the
// case asserts Mermaide's and says why:
// - Codewhale picks the strongest action inside a layer (deny > ask > allow); Mermaide takes the
//   last matching rule in a layer (design: "when several rules match, the last one wins").
// - Codewhale lets a higher layer's allow beat a lower layer's deny; Mermaide lets a later layer
//   win too, except that a deny from a config file survives every merge. Codewhale's lower
//   "agent" layer maps to Mermaide's built-in layer, whose denies a rule may override (R10.3).
// - Codewhale's "trusted prefixes" are Mermaide's known-safe command table (Gemini's), used only
//   when no rule matches. The `Never` approval case is left out: there's no non-interactive mode
//   yet (the headless runner, R2.14, brings it).
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { compilePolicy, PolicyEngine, type LayerInput } from "../src/index.ts";
import { fixture, shell } from "./support.ts";

const rule = (pattern: string, decision: "allow" | "ask" | "deny") => ({ kind: "shell", pattern, decision });

/** An engine over the given layers, with the fixture's floors. */
async function withLayers(layers: LayerInput[]): Promise<PolicyEngine> {
  const base = await fixture();
  const { policy, problems } = compilePolicy(layers);
  expect(problems).toEqual([]);
  return PolicyEngine.fromPolicy({ policy, floors: base.engine.floors, files: base.engine.files });
}

describe("authorization order", () => {
  it("a deny from one file beats an allow from another (deny survives the merge)", async () => {
    const { engine } = await fixture({ workspace: { version: 1, rules: [rule("cargo publish*", "deny")] }, user: { version: 1, rules: [rule("cargo publish*", "allow")] } });
    const verdict = shell(engine, "cargo publish --dry-run");
    expect(verdict.decision).toBe("deny");
    expect(verdict.rule).toMatchObject({ layer: "workspace", pattern: "cargo publish*" });
  });

  it("a later layer's allow beats an earlier built-in deny", async () => {
    const engine = await withLayers([
      { source: "builtin", file: null, config: { version: 1, defaults: { shell: "ask" }, rules: [rule("cargo test --workspace", "deny")] } },
      { source: "user", file: "user.yaml", config: { version: 1, rules: [rule("cargo test *", "allow")] } },
    ]);
    const verdict = shell(engine, "cargo test --workspace");
    expect(verdict.decision).toBe("allow");
    expect(verdict.rule).toMatchObject({ layer: "user", pattern: "cargo test *" });
  });

  it("inside one layer the last matching rule wins, whatever its action", async () => {
    const allowLast = await withLayers([{ source: "user", file: "user.yaml", config: { version: 1, rules: [rule("*", "deny"), rule("cargo test --workspace", "allow")] } }]);
    // Codewhale: deny (action beats specificity). Mermaide: the later allow.
    expect(shell(allowLast, "cargo test --workspace").decision).toBe("allow");
    const denyLast = await withLayers([{ source: "user", file: "user.yaml", config: { version: 1, rules: [rule("cargo test --workspace", "allow"), rule("*", "deny")] } }]);
    expect(shell(denyLast, "cargo test --workspace").decision).toBe("deny");
  });

  it("the more specific of two same-layer allows decides when it comes last", async () => {
    const engine = await withLayers([{ source: "user", file: "user.yaml", config: { version: 1, rules: [rule("*", "allow"), rule("cargo test *", "allow")] } }]);
    const verdict = shell(engine, "cargo test --workspace");
    expect(verdict.decision).toBe("allow");
    expect(verdict.rule?.pattern).toBe("cargo test *");
  });

  it("a rule's ask beats the known-safe table", async () => {
    const { engine } = await fixture({ user: { version: 1, rules: [rule("git status*", "ask")] } });
    const verdict = shell(engine, "git status --short");
    expect(verdict.decision).toBe("ask");
    expect(verdict.source).toBe("rule");
    expect(verdict.suggestions).toEqual([]);
  });

  it("the known-safe table decides when no rule matches", async () => {
    const { engine } = await fixture();
    const verdict = shell(engine, "git status --short");
    expect(verdict.decision).toBe("allow");
    expect(verdict.rule).toBeUndefined();
  });

  it("a known-safe command never approves a chain, and a denied segment blocks all of it", async () => {
    const { engine } = await fixture({ user: stringify({ version: 1, rules: [rule("npm publish*", "deny")] }) });
    expect(shell(engine, "git log ; cargo build").decision).toBe("ask");
    expect(shell(engine, "ls && npm publish").decision).toBe("deny");
  });

  it("hard floors come before every rule", async () => {
    const { engine } = await fixture({ user: { version: 1, rules: [rule("*", "allow"), { kind: "write", pattern: "*", decision: "allow" }] } });
    expect(shell(engine, "git push origin main").decision).toBe("deny");
    expect(shell(engine, "sudo ls").decision).toBe("deny");
    expect(engine.evaluate({ kind: "write", target: "/etc/hosts" }).decision).toBe("deny");
    expect(shell(engine, "npm test").decision).toBe("allow");
  });
});
