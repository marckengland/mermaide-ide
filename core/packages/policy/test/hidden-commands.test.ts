// Commands a shell runs that don't appear as commands (task 3.6, R10.7): `(( word > n ))` under
// dash, `builtin` as a wrapper, `source /dev/stdin` fed a script, alias values, and quoted text in
// arithmetic. Whether a shell ran each case comes from running it under /bin/sh, dash, bash 3.2 and
// 5.2, and zsh 5.9 on macOS and Debian, with danger_cmd on PATH.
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
  // a. dash runs `(( word > n ))` as `word` with its output sent to a file named n.
  { command: "(( danger_cmd > 3 ))", runs: true, deny: "deny", ask: "ask" },
  { command: "(( curl > 3 ))", runs: false, deny: "allow", ask: "ask" },
  { command: "i=0; (( i > 3 )) || true", runs: false, deny: "allow", ask: "allow" },
  // b. `builtin`, stacked or not.
  { command: "builtin eval danger_cmd", runs: true, deny: "deny", ask: "ask" },
  { command: "builtin command danger_cmd", runs: true, deny: "deny", ask: "ask" },
  { command: "builtin builtin eval danger_cmd", runs: true, deny: "deny", ask: "ask" },
  { command: "builtin source /dev/stdin <<< danger_cmd", runs: true, deny: "deny", ask: "ask" },
  // c. `source` of the shell's own descriptor runs what's fed to it.
  { command: "source /dev/stdin <<< danger_cmd", runs: true, deny: "deny", ask: "ask" },
  { command: ". /dev/stdin <<< danger_cmd", runs: true, deny: "deny", ask: "ask" },
  { command: "source /dev/fd/0 <<< danger_cmd", runs: true, deny: "deny", ask: "ask" },
  { command: ". /proc/self/fd/0 <<< danger_cmd", runs: true, deny: "deny", ask: "ask" },
  { command: "source /dev/stdin <<EOF\ndanger_cmd\nEOF", runs: true, deny: "deny", ask: "ask" },
  { command: "source /dev/fd/3 3<<< danger_cmd", runs: true, deny: "deny", ask: "ask" },
  { command: "echo danger_cmd | source /dev/stdin", runs: true, deny: "ask", ask: "ask" },
  // d. Alias values.
  { command: "alias x=danger_cmd; x", runs: false, deny: "deny", ask: "ask" },
  { command: "alias x=danger_cmd\nx", runs: true, deny: "deny", ask: "ask" },
  { command: "alias x='danger_cmd'\nx", runs: true, deny: "deny", ask: "ask" },
  { command: "shopt -s expand_aliases\nalias x=danger_cmd\nx", runs: true, deny: "deny", ask: "ask" },
  // No `2>/dev/null` after setopt: on Windows that's a write outside the workspace, a floor deny before the alias is looked at.
  { command: "setopt aliases; alias x=danger_cmd\nx", runs: true, deny: "deny", ask: "ask" },
  { command: 'alias x="echo hi"; alias y=danger_cmd; y', runs: false, deny: "deny", ask: "ask" },
  { command: "builtin alias y=danger_cmd\ny", runs: true, deny: "deny", ask: "ask" },
  // e. Quoted or escaped substitutions in arithmetic.
  { command: "echo $(( 'a[$(danger_cmd)]' ))", runs: true, deny: "deny", ask: "ask" },
  { command: "echo $[ 'a[$(danger_cmd)]' ]", runs: true, deny: "deny", ask: "ask" },
  { command: "echo $(( a[\\$(danger_cmd)] ))", runs: true, deny: "deny", ask: "ask" },
  { command: "echo $(( 'a[`danger_cmd`]' ))", runs: true, deny: "ask", ask: "ask" },
  { command: "(( 'a[$(danger_cmd)]' ))", runs: true, deny: "deny", ask: "ask" },
  { command: "echo $(( x * 2 ))", runs: false, deny: "allow", ask: "allow" },
  { command: "echo $[ 1+2 ]", runs: false, deny: "allow", ask: "allow" },
];

describe("commands a shell runs without naming them", () => {
  it.each(cases)("$command: deny policy $deny, ask policy $ask", async ({ command, runs, deny, ask }) => {
    const denying = await fixture({ user: denyPolicy });
    const asking = await fixture({ user: askPolicy });
    const verdicts = { deny: shell(denying.engine, command).decision, ask: shell(asking.engine, command).decision };
    expect(verdicts).toEqual({ deny, ask });
    if (runs) expect([verdicts.deny, verdicts.ask]).not.toContain("allow");
  });

  it("analyzes `$[ … ]` once, not once per level down to the depth limit", async () => {
    await fixture();
    expect(analyzeShell("echo $[ 1+2 ]").commands.map((command) => command.origin)).toEqual(["command"]);
    expect(analyzeShell("echo $[ x+1 ]").commands.map((command) => command.origin)).toEqual(["fallback", "command"]);
  });
});
