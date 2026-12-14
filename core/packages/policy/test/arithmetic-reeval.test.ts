// Arithmetic that re-evaluates text (task 3.6, R10.7). bash evaluates a variable's value, or a
// quoted operand, as an arithmetic expression, subscripts and all, so `x='a[$(danger_cmd)]'; (( x ))`
// runs danger_cmd without it appearing as a command. Whether a shell ran each case comes from
// running it under /bin/sh, dash, bash 3.2 and 5.2, and zsh 5.9 on macOS and Debian, with
// danger_cmd on PATH.
import { describe, expect, it } from "vitest";
import { analyzeShell } from "../src/index.ts";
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
  /** Whether some shell ran danger_cmd. */
  readonly runs: boolean;
  readonly deny: Decision;
  readonly ask: Decision;
}

const cases: readonly Case[] = [
  // a. A variable's value, evaluated where arithmetic is done.
  { command: "x='a[$(danger_cmd)]'; (( x ))", runs: true, deny: "deny", ask: "ask" },
  { command: "x='a[$(danger_cmd)]'; echo $(( x ))", runs: true, deny: "deny", ask: "ask" },
  { command: "x='a[$(danger_cmd)]'; echo $((x+1))", runs: true, deny: "deny", ask: "ask" },
  { command: "x='a[$(danger_cmd)]'; echo $[x]", runs: true, deny: "deny", ask: "ask" },
  { command: "x='a[$(danger_cmd)]'; echo ${a[x]}", runs: true, deny: "deny", ask: "ask" },
  { command: "x='a[$(danger_cmd)]'; [[ $x -eq 0 ]]", runs: true, deny: "deny", ask: "ask" },
  { command: "x='a[$(danger_cmd)]'; [[ x -eq 0 ]]", runs: true, deny: "deny", ask: "ask" },
  { command: "[[ 'a[$(danger_cmd)]' -eq 0 ]]", runs: true, deny: "deny", ask: "ask" },
  // b. `let` and integer variables.
  { command: "let 'a[$(danger_cmd)]'", runs: true, deny: "deny", ask: "ask" },
  { command: 'let "x=a[\\$(danger_cmd)]"', runs: true, deny: "deny", ask: "ask" },
  { command: "declare -i x; x='a[$(danger_cmd)]'", runs: true, deny: "deny", ask: "ask" },
  { command: "declare -i x='a[$(danger_cmd)]'", runs: true, deny: "deny", ask: "ask" },
  { command: "typeset -i x='a[$(danger_cmd)]'", runs: true, deny: "deny", ask: "ask" },
  { command: "f() { local -i x='a[$(danger_cmd)]'; }; f", runs: true, deny: "deny", ask: "ask" },
  { command: "declare -i x; x+='a[$(danger_cmd)]'", runs: true, deny: "deny", ask: "ask" },
  // c. A subscripted name, whose subscript is evaluated.
  { command: "declare 'a[$(danger_cmd)]=1'", runs: true, deny: "deny", ask: "ask" },
  { command: "printf -v 'a[$(danger_cmd)]' x", runs: true, deny: "deny", ask: "ask" },
  { command: "read 'a[$(danger_cmd)]' <<< x", runs: true, deny: "deny", ask: "ask" },
  { command: "[[ -v 'a[$(danger_cmd)]' ]]", runs: true, deny: "deny", ask: "ask" },
  { command: "test -v 'a[$(danger_cmd)]'", runs: true, deny: "deny", ask: "ask" },
  { command: "a=(1); unset 'a[$(danger_cmd)]'", runs: true, deny: "deny", ask: "ask" },
  { command: "declare -A a; unset 'a[$(danger_cmd)]'", runs: true, deny: "deny", ask: "ask" },
  // d. Ordinary arithmetic keeps its verdict.
  { command: "((i++))", runs: false, deny: "allow", ask: "allow" },
  { command: "x=$((a+1))", runs: false, deny: "allow", ask: "allow" },
  { command: "declare -i n=5", runs: false, deny: "allow", ask: "ask" },
  { command: "[[ $n -eq 3 ]]", runs: false, deny: "allow", ask: "allow" },
  { command: "let i++", runs: false, deny: "allow", ask: "ask" },
  { command: "read -r line", runs: false, deny: "allow", ask: "ask" },
  { command: "printf -v out '%s' x", runs: false, deny: "allow", ask: "ask" },
  { command: "unset x", runs: false, deny: "allow", ask: "ask" },
  // e. Quoted text nothing evaluates.
  { command: "echo '$(danger_cmd)'", runs: false, deny: "allow", ask: "allow" },
];

describe("arithmetic that re-evaluates quoted text", () => {
  it.each(cases)("$command: deny policy $deny, ask policy $ask", async ({ command, runs, deny, ask }) => {
    const denying = await fixture({ user: denyPolicy });
    const asking = await fixture({ user: askPolicy });
    const verdicts = { deny: shell(denying.engine, command).decision, ask: shell(asking.engine, command).decision };
    expect(verdicts).toEqual({ deny, ask });
    if (runs) expect([verdicts.deny, verdicts.ask]).not.toContain("allow");
  });

  it("names the construct that evaluates the text", async () => {
    await fixture();
    expect(analyzeShell("x='a[$(danger_cmd)]'; (( x ))").asks).toContainEqual({ reason: "arithmetic", detail: "(( x )) evaluates a[$(danger_cmd)] as arithmetic" });
    expect(analyzeShell("((i++))").asks).toEqual([]);
  });
});
