// Copyright 2025 OpenAI
// SPDX-License-Identifier: Apache-2.0
// Ported from: openai/codex@e72da2b53805894878023d01949a25a082e0a5cb codex-rs/execpolicy/tests/basic.rs
//
// Modified by the Mermaide contributors: `basic_match`, `only_first_token_alias_expands_to_multiple_rules`,
// `tail_aliases_are_not_cartesian_expanded`, `add_prefix_rule_rejects_empty_prefix`,
// `match_and_not_match_examples_are_enforced`, and `append_allow_prefix_rule_dedupes_existing_rule`,
// against Mermaide's permissions.yaml `prefix` rules (Starlark `prefix_rule(...)` becomes a YAML
// rule) and the "always allow" writer. Codex's `--config` example becomes git's `-c`, which is
// the real global option.
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { expandPrefix, matchesPrefix } from "../src/prefix-rule.ts";
import { appendRules } from "../src/rules-file.ts";
import { compileLayer, decideByRules, shellSubject } from "../src/rules.ts";
import { initShellParser } from "../src/shell.ts";

beforeAll(async () => {
  await initShellParser();
});

const layer = (rules: unknown[]) => compileLayer({ source: "user", file: "test.yaml", config: { version: 1, rules } });

describe("Codex prefix rules", () => {
  it("basic match", () => {
    const { layer: compiled, problems } = layer([{ kind: "shell", prefix: ["git", "status"], decision: "allow" }]);
    expect(problems).toEqual([]);
    const rule = decideByRules({ layers: [compiled] }, "shell", shellSubject(["git", "status"]));
    expect(rule?.decision).toBe("allow");
    expect(rule?.display).toBe('["git","status"]');
  });

  it("only the first word's alternatives expand to several rules", () => {
    const expanded = expandPrefix([["bash", "sh"], ["-c", "-l"]]);
    expect(expanded).toEqual({ ok: true, patterns: [{ first: "bash", rest: [["-c", "-l"]] }, { first: "sh", rest: [["-c", "-l"]] }] });
    if (!expanded.ok) return;
    const [bash, sh] = expanded.patterns;
    expect(bash && matchesPrefix(bash, ["bash", "-c", "echo", "hi"])).toEqual(["bash", "-c"]);
    expect(sh && matchesPrefix(sh, ["sh", "-l", "echo", "hi"])).toEqual(["sh", "-l"]);
  });

  it("tail alternatives aren't expanded into every combination", () => {
    const expanded = expandPrefix(["npm", ["i", "install"], ["--legacy-peer-deps", "--no-save"]]);
    expect(expanded).toEqual({ ok: true, patterns: [{ first: "npm", rest: [["i", "install"], ["--legacy-peer-deps", "--no-save"]] }] });
    if (!expanded.ok) return;
    const [npm] = expanded.patterns;
    expect(npm && matchesPrefix(npm, ["npm", "i", "--no-save", "lodash"])).toEqual(["npm", "i", "--no-save"]);
    expect(npm && matchesPrefix(npm, ["npm", "install", "lodash"])).toBeUndefined();
  });

  it("an empty prefix is rejected", () => {
    expect(expandPrefix([])).toEqual({ ok: false, message: "a prefix needs at least one word" });
    const { problems } = layer([{ kind: "shell", prefix: [[]], decision: "allow" }]);
    expect(problems).toHaveLength(1);
  });

  it("match and notMatch examples are enforced when the file loads", () => {
    const good = layer([{ kind: "shell", prefix: ["git", "status"], decision: "allow", match: ["git status"], notMatch: ["git -c color.status=always status"] }]);
    expect(good.problems).toEqual([]);
    const policy = { layers: [good.layer] };
    expect(decideByRules(policy, "shell", shellSubject(["git", "status"]))?.decision).toBe("allow");
    expect(decideByRules(policy, "shell", shellSubject(["git", "-c", "color.status=always", "status"]))).toBeUndefined();

    const missed = layer([{ kind: "shell", prefix: ["git", "status"], decision: "allow", match: ["git log"] }]);
    expect(missed.layer.broken).toMatch(/doesn't match its example "git log"/);
    const matched = layer([{ kind: "shell", prefix: ["git"], decision: "allow", notMatch: ["git status"] }]);
    expect(matched.layer.broken).toMatch(/matches "git status", which it lists under notMatch/);
  });

  it("appending an allow rule twice writes it once", () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "mermaide-rules-")), "rules", "permissions.yaml");
    expect(appendRules(file, [{ kind: "shell", pattern: "python3 *", decision: "allow" }])).toEqual({ ok: true, added: 1 });
    expect(appendRules(file, [{ kind: "shell", pattern: "python3 *", decision: "allow" }])).toEqual({ ok: true, added: 0 });
    expect(readFileSync(file, "utf8")).toBe('version: 1\nrules:\n  - { kind: shell, pattern: python3 *, decision: allow }\n');
  });
});
