// Property (task 3.6, R10.7): a command line that contains a denied command is never allowed,
// however it's composed.
//
// **Validates: Requirements 10.1, 10.6, 10.7**
//
// The worst case for the policy: shell commands and writes are allowed by default, so anything
// the analysis misses would come out "allow". Denied commands are spelled in the ways a shell
// accepts (wrappers, assignments, paths, quoting, escapes, inserted flags) and composed with every
// operator and construct tree-sitter-bash splits: chains, pipes, subshells, groups, `if`,
// functions, background jobs, negation, substitutions, `bash -c`, `eval`, a heredoc fed to a
// shell, redirects, and `((…))`, which dash runs as nested subshells.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fixture, shell } from "./support.ts";

const rules = {
  version: 1,
  defaults: { shell: "allow", write: "allow" },
  rules: [
    { kind: "shell", pattern: "danger_cmd*", decision: "deny" },
    { kind: "shell", pattern: "git push", decision: "deny" },
  ],
};

const word = fc.constantFrom("x", "-v", "--flag", "file.txt", "42", "a=b", "src/");

/** `danger_cmd` spelled as the shell would still run it. */
const dangerWord = fc.constantFrom("danger_cmd", "/usr/local/bin/danger_cmd", "./danger_cmd", "'danger_cmd'", '"danger_cmd"', "d\\anger_cmd", "danger_c'm'd", '"danger"_cmd');
const gitWord = fc.constantFrom("git", "/usr/bin/git", "'git'");
const pushWord = fc.constantFrom("push", "'push'", '"push"', "pu\\sh");
const gitFlags = fc.constantFrom("", "-c color.ui=never ", "--no-pager ", "-C . ", "--git-dir=.git ");

const wrapper = fc.constantFrom("", "FOO=1 ", "env ", "env -i A=1 ", "timeout 5 ", "nice -n 5 ", "nohup ", "command ", "time ", "exec ", "xargs ", "stdbuf -oL ");

const denied: fc.Arbitrary<string> = fc.oneof(
  fc.tuple(wrapper, dangerWord, fc.array(word, { maxLength: 3 })).map(([wrap, command, args]) => `${wrap}${command}${args.map((arg) => ` ${arg}`).join("")}`),
  fc.tuple(wrapper, gitWord, gitFlags, pushWord, fc.array(word, { maxLength: 2 })).map(([wrap, git, flags, push, args]) => `${wrap}${git} ${flags}${push}${args.map((arg) => ` ${arg}`).join("")}`),
);

const benign = fc.constantFrom("ls", "echo hi", "git status", "npm test", "cat README.md", "true", "pwd", "make build");

const singleQuoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;
const doubleQuoted = (text: string): string => `"${text.replace(/["\\$`]/g, "\\$&")}"`;

/** Put a command line inside another construct. */
const baseConstructs = (inner: fc.Arbitrary<string>): fc.Arbitrary<string>[] => [
    fc.tuple(inner, benign, fc.constantFrom(" && ", " || ", "; ", " | ", "\n", " & ")).map(([a, b, op]) => `${a}${op}${b}`),
    fc.tuple(benign, inner, fc.constantFrom(" && ", " || ", "; ", " | ", "\n", " & ")).map(([b, a, op]) => `${b}${op}${a}`),
    inner.map((a) => `(${a})`),
    inner.map((a) => `{ ${a}; }`),
    inner.map((a) => `if true; then ${a}; fi`),
    inner.map((a) => `while false; do ${a}; done`),
    inner.map((a) => `for f in 1; do ${a}; done`),
    inner.map((a) => `f() { ${a}; }; f`),
    inner.map((a) => `! ${a}`),
    inner.map((a) => `echo $(${a})`),
    inner.map((a) => `echo "$(${a})"`),
    inner.map((a) => `X=$(${a}) ls`),
    inner.map((a) => `cat <(${a})`),
    inner.map((a) => `bash -c ${singleQuoted(a)}`),
    inner.map((a) => `sh -lc ${doubleQuoted(a)}`),
    inner.map((a) => `eval ${doubleQuoted(a)}`),
    inner.map((a) => `cat <<EOF | sh\n${a}\nEOF`),
    inner.map((a) => `bash <<< ${singleQuoted(a)}`),
    inner.map((a) => `${a} > out.txt 2>&1`),
    inner.map((a) => `>log.txt ${a}`),
];

// `((…))`: arithmetic to bash and zsh, two nested subshells to dash, which runs the inner text.
// A variable's value or `let`'s operand: bash evaluates it as arithmetic and runs the subscript's substitution.
const wrap = (inner: fc.Arbitrary<string>): fc.Arbitrary<string> =>
  fc.oneof(
    ...baseConstructs(inner),
    inner.map((a) => `((${a}))`),
    inner.map((a) => `x=${singleQuoted(`a[$(${a})]`)}; ((x))`),
    inner.map((a) => `let ${singleQuoted(`a[$(${a})]`)}`),
  );

const composedWith = (wrapIn: (inner: fc.Arbitrary<string>) => fc.Arbitrary<string>): fc.Arbitrary<string> =>
  fc.integer({ min: 0, max: 3 }).chain((depth) => {
    let command = denied;
    for (let i = 0; i < depth; i++) command = wrapIn(command);
    return command;
  });

const neverAllowed = (engine: Parameters<typeof shell>[0], arbitrary: fc.Arbitrary<string>) =>
  fc.property(arbitrary, (command) => {
    const verdict = shell(engine, command);
    expect(verdict.decision, command).not.toBe("allow");
  });

describe("a denied segment", () => {
  it("is never allowed, however it's composed", async () => {
    const { engine } = await fixture({ user: rules });
    // The policy isn't just refusing everything.
    expect(shell(engine, "ls && echo hi | cat > out.txt").decision).toBe("allow");
    fc.assert(neverAllowed(engine, composedWith(wrap)), { numRuns: 1000 });
  });

  it("replays the ((exec /usr/local/bin/danger_cmd)) counterexample", async () => {
    const { engine } = await fixture({ user: rules });
    // Found before `((…))` was a construct, as `(${a})` twice, so the replay uses the generator it
    // was found with. A passing replay goes on past run 328, so the first value is the one checked.
    const original = composedWith((inner) => fc.oneof(...baseConstructs(inner)));
    const replayed: string[] = [];
    fc.assert(fc.property(original, (command) => void replayed.push(command)), { seed: -407207719, path: "328" });
    expect(replayed[0]).toBe("((exec /usr/local/bin/danger_cmd))");
    const prop = neverAllowed(engine, original);
    fc.assert(prop, { seed: -407207719, path: "328" });
  });
});
