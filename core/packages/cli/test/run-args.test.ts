import { describe, expect, it } from "vitest";
import { parseCommand } from "../src/args.ts";

const base = ["run", "--policy", "ci.yaml", "--budget", "0.25"];
describe("non-interactive run arguments", () => {
  it.each([
    ["--prompt", "Check the implementation", "prompt"],
    ["--task", "sample:2.1", "task"],
    ["--command", "/context", "command"],
  ])("accepts %s with an explicit policy and budget", (flag, value, kind) => {
    expect(parseCommand([...base, flag, value, "--json"])).toMatchObject({ ok: true, command: { kind: "run", args: { input: { kind, value }, policy: "ci.yaml", budget: 0.25, json: true, timeout: 600 } } });
  });
  it.each([
    base, [...base, "--prompt", "x", "--command", "usage"],
    ["run", "--prompt", "x", "--budget", "1"], ["run", "--prompt", "x", "--policy", "ci.yaml"],
    [...base, "--prompt", ""], [...base, "--task", "no-task-id"],
    [...base, "--prompt", "x", "--allow-all"], [...base, "--prompt", "x", "--timeout", "0"],
    [...base, "--prompt", "x", "--timeout", "86401"], [...base, "--prompt", "x", "--root", "../private"],
    ...["-1", "NaN", "Infinity", "1000001", ""].map(value => ["run", "--policy", "ci.yaml", "--budget", value, "--prompt", "x"]),
  ])("rejects invalid input %#", (...argv) => { expect(parseCommand(argv)).toMatchObject({ ok: false }); });
  it("accepts a zero budget and explicit existing CLI locations", () => {
    expect(parseCommand(["run", "--command", "usage", "--policy", "ci.yaml", "--budget", "0", "--workspace", "/w", "--data-dir", "/d", "--model", "acme/fake", "--root", ".kiro/specs", "--timeout", "5"])).toMatchObject({ ok: true, command: { args: { budget: 0, workspace: "/w", dataDir: "/d", model: "acme/fake", root: ".kiro/specs", timeout: 5 } } });
  });
});
