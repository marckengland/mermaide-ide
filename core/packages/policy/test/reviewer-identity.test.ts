import { describe, expect, it } from "vitest";
import { compilePolicy, reviewerSettings, shellSubject } from "../src/index.ts";

describe("reviewer compiled matcher identity", () => {
  it("distinguishes wildcard and prefix rules with identical display text", () => {
    const compile = (rule: unknown) => compilePolicy([{ source: "user", file: null, config: { version: 1, reviewer: { enabled: true, kinds: ["shell"] }, rules: [rule] } }]).policy;
    const wildcard = compile({ kind: "shell", decision: "ask", pattern: '["pwd"]' });
    const prefix = compile({ kind: "shell", decision: "ask", prefix: ["pwd"] });
    expect(wildcard.layers[0]!.rules[0]!.display).toBe(prefix.layers[0]!.rules[0]!.display);
    expect(wildcard.layers[0]!.rules[0]!.matches(shellSubject(["pwd"]))).toBe(false);
    expect(prefix.layers[0]!.rules[0]!.matches(shellSubject(["pwd"]))).toBe(true);
    expect(reviewerSettings(wildcard).identity).not.toBe(reviewerSettings(prefix).identity);
  });
});
