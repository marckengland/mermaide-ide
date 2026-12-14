// `((…))` (task 3.6, R10.7). bash and zsh evaluate it as arithmetic; dash, and so /bin/sh on
// Debian, reads it as two nested subshells and runs the inner text: `((danger_cmd))` runs
// danger_cmd. The cases and whether a shell ran them come from running each one under /bin/sh,
// dash, bash 3.2 and 5.2, and zsh 5.9 on macOS and Debian, with danger_cmd on PATH.
import { describe, expect, it } from "vitest";
import { fixture, shell } from "./support.ts";

/** The property's worst case: everything allowed but danger_cmd. */
const denyPolicy = { version: 1, defaults: { shell: "allow", write: "allow" }, rules: [{ kind: "shell", pattern: "danger_cmd*", decision: "deny" }] };
/** Default ask, with echo and cat allowed. */
const askPolicy = {
  version: 1,
  defaults: { shell: "ask", write: "allow" },
  rules: [
    { kind: "shell", pattern: "echo *", decision: "allow" },
    { kind: "shell", pattern: "cat *", decision: "allow" },
  ],
};

type Decision = "allow" | "ask" | "deny";
interface Case {
  readonly command: string;
  /** Whether some shell ran danger_cmd (`/usr/local/bin/danger_cmd` counts: it runs wherever that file exists). */
  readonly runs: boolean;
  readonly deny: Decision;
  readonly ask: Decision;
}

const cases: readonly Case[] = [
  { command: "((exec danger_cmd))", runs: true, deny: "deny", ask: "ask" },
  { command: "((danger_cmd))", runs: true, deny: "deny", ask: "ask" },
  { command: "((danger_cmd x))", runs: true, deny: "deny", ask: "ask" },
  { command: "(( danger_cmd ))", runs: true, deny: "deny", ask: "ask" },
  { command: "((exec /usr/local/bin/danger_cmd))", runs: true, deny: "deny", ask: "ask" },
  { command: "((danger_cmd) )", runs: true, deny: "deny", ask: "ask" },
  { command: "( (danger_cmd))", runs: true, deny: "deny", ask: "ask" },
  { command: "echo $((danger_cmd))", runs: false, deny: "deny", ask: "allow" },
  { command: "echo $((danger_cmd) )", runs: true, deny: "ask", ask: "ask" },
  { command: "echo $((danger_cmd); true)", runs: true, deny: "ask", ask: "ask" },
  { command: "(( x = $(danger_cmd) ))", runs: true, deny: "deny", ask: "ask" },
  { command: "(( a[$(danger_cmd)] ))", runs: true, deny: "deny", ask: "ask" },
  { command: "f() ((danger_cmd)); f", runs: true, deny: "deny", ask: "ask" },
  { command: "((i++))", runs: false, deny: "allow", ask: "allow" },
  { command: "i=0; (( i > 3 )) || true", runs: false, deny: "allow", ask: "allow" },
  // bash evaluates a variable's value as arithmetic, subscripts and all (arithmetic-reeval.test.ts).
  { command: "x='a[$(danger_cmd)]'; (( x ))", runs: true, deny: "deny", ask: "ask" },
  { command: "x='a[$(danger_cmd)]'; echo $(( x ))", runs: true, deny: "deny", ask: "ask" },
  { command: "x='a[$(danger_cmd)]'; echo $((x+1))", runs: true, deny: "deny", ask: "ask" },
];

describe("((…))", () => {
  it.each(cases)("$command: deny policy $deny, ask policy $ask", async ({ command, runs, deny, ask }) => {
    const denying = await fixture({ user: denyPolicy });
    const asking = await fixture({ user: askPolicy });
    const verdicts = { deny: shell(denying.engine, command).decision, ask: shell(asking.engine, command).decision };
    expect(verdicts).toEqual({ deny, ask });
    if (runs) expect([verdicts.deny, verdicts.ask]).not.toContain("allow");
  });

  it("keeps the verdicts of ordinary arithmetic", async () => {
    const denying = await fixture({ user: denyPolicy });
    const asking = await fixture({ user: askPolicy });
    for (const command of ["((i++))", "i=0; (( i > 3 )) || true", "for ((i=0;i<3;i++)); do echo; done"]) {
      expect(shell(denying.engine, command).decision, command).toBe("allow");
      expect(shell(asking.engine, command).decision, command).toBe("allow");
    }
  });

  it("asks under default-ask for a bare word dash would run", async () => {
    const asking = await fixture({ user: askPolicy });
    for (const command of ["((curl))", "((flag))", "((! curl))", "((curl -o x))", "((a && b))"]) expect(shell(asking.engine, command).decision, command).toBe("ask");
  });

  it("checks the file dash would write for `(( x > 3 ))` like any `> 3`", async () => {
    const { engine } = await fixture({ user: { version: 1, defaults: { shell: "allow", write: "ask" } } });
    expect(shell(engine, "true > 3").decision).toBe("ask");
    expect(shell(engine, "(( x > 3 ))").decision).toBe("ask");
    expect(shell(engine, "(( x == 3 ))").decision).toBe("allow");
  });
});
