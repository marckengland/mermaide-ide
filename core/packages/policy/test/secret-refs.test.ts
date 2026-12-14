// `$env:NAME` references (R10.9): resolved from the keychain, then the environment, only when a
// process is about to start, and only into that process. The spec keeps the reference, and a
// value the process prints back is redacted. Real child processes.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { environmentLookup, keychainLookup, Redactor, SecretReferences, secretReferenceNames, shellKindOf, type PreparedSpawn } from "../src/index.ts";

const VALUE = ["tok", "en-", "4f9c", "2b7e", "91d0"].join("");

/** A keychain as `@mermaide/keychain` exposes it, over a map. */
const keychain = (entries: Record<string, string>, locked = false) => ({
  get: (name: string) => Promise.resolve(locked ? { ok: false as const, error: { message: "User interaction is not allowed." } } : { ok: true as const, value: entries[name] }),
});

/** Run a prepared spec and collect stdout. */
function run(prepared: PreparedSpawn): Promise<string> {
  const child = prepared.command !== undefined ? spawn("/bin/sh", ["-c", prepared.command], { env: prepared.env }) : spawn(process.execPath, [...(prepared.args ?? [])], { env: prepared.env });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}`))));
  });
}

describe("secret references", () => {
  it("are found by name in text", () => {
    expect(secretReferenceNames("curl -H 'x' $env:API_TOKEN $env:_OTHER1 $env:API_TOKEN $env:9bad env:NOPE")).toEqual(["API_TOKEN", "_OTHER1"]);
  });

  it("tell a shell's kind from its path", () => {
    expect(["/bin/sh", "/bin/bash", "/usr/local/bin/zsh", "C:\\Program Files\\Git\\bin\\bash.exe"].map(shellKindOf)).toEqual(["posix", "posix", "posix", "posix"]);
    expect(["powershell.exe", "PowerShell.EXE", "C:\\Program Files\\PowerShell\\7\\pwsh.exe", "/usr/local/bin/pwsh"].map(shellKindOf)).toEqual(["powershell", "powershell", "powershell", "powershell"]);
  });

  // A value full of each shell's syntax: if it were ever written into the line, it would run.
  const HOSTILE = `x"; touch pwned; echo "$(touch pwned)\`touch pwned\`'; Remove-Item -Recurse .; '$env:OTHER`;
  const line = `echo bare $env:DEMO_TOKEN "double $env:DEMO_TOKEN" 'single $env:DEMO_TOKEN' "$env:DEMO_TOKEN.Length" $env:DEMO_TOKENS`;

  it.each([
    ["posix", `echo bare \${DEMO_TOKEN} "double \${DEMO_TOKEN}" 'single \${DEMO_TOKEN}' "\${DEMO_TOKEN}.Length" \${DEMO_TOKENS}`],
    ["powershell", line],
  ] as const)("write each reference as a %s variable, in and out of quotes, and never the value", async (shell, expected) => {
    const refs = new SecretReferences({ lookups: [environmentLookup({ DEMO_TOKEN: HOSTILE, DEMO_TOKENS: "other-value-9" })] });
    const spec = { command: line, shell };
    const prepared = await refs.prepare(spec, { PATH: "/bin" });
    if (!prepared.ok) throw new Error(prepared.error.message);
    expect(prepared.value.command).toBe(expected);
    expect(prepared.value.command).not.toContain("pwned");
    expect(prepared.value.env).toEqual({ PATH: "/bin", DEMO_TOKEN: HOSTILE, DEMO_TOKENS: "other-value-9" });
    expect(spec).toEqual({ command: line, shell });
  });

  // About /bin/sh itself: the `${NAME}` it expands, `printf`, and `wc`. Windows has no /bin/sh.
  it.skipIf(process.platform === "win32")("reach a shell command's child only through its environment, and the spec keeps the reference", async () => {
    const redactor = new Redactor();
    const refs = new SecretReferences({ lookups: [environmentLookup({ DEMO_TOKEN: VALUE })], known: redactor });
    const spec = { command: 'printf "%s\\n" "$env:DEMO_TOKEN" && printf "%s" "$env:DEMO_TOKEN" | wc -c', shell: "posix" } as const;
    const prepared = await refs.prepare(spec, { PATH: process.env.PATH });
    if (!prepared.ok) throw new Error(prepared.error.message);
    // The command line has a variable, not the value, so it doesn't show in `ps`.
    expect(prepared.value.command).toBe('printf "%s\\n" "${DEMO_TOKEN}" && printf "%s" "${DEMO_TOKEN}" | wc -c');
    expect(prepared.value.command).not.toContain(VALUE);
    expect(prepared.value.env.DEMO_TOKEN).toBe(VALUE);
    expect(prepared.value.names).toEqual(["DEMO_TOKEN"]);
    expect(spec.command).toContain("$env:DEMO_TOKEN");
    const out = await run(prepared.value);
    expect(out.split("\n")[0]).toBe(VALUE);
    expect(out.split("\n")[1]?.trim()).toBe(String(VALUE.length));
    // What the child printed back is redacted before anything keeps it.
    expect(redactor.redact(out).text.split("\n")[0]).toBe("[redacted:$env:DEMO_TOKEN]");
  });

  // Real shells: the hostile value comes out as data, and none of it runs. PowerShell only where
  // it's installed (`pwsh`, or Windows PowerShell on Windows).
  const pwsh = process.platform === "win32" ? "powershell.exe" : spawnSync("pwsh", ["-NoProfile", "-c", "exit 0"]).status === 0 ? "pwsh" : undefined;
  it.for([
    ["posix", process.platform === "win32" ? undefined : "/bin/sh", `printf '%s|%s' "$env:DEMO_TOKEN" 'single $env:DEMO_TOKEN'`],
    ["powershell", pwsh, `[Console]::Out.Write("$env:DEMO_TOKEN" + '|' + 'single $env:DEMO_TOKEN')`],
  ] as const)("run a %s child that sees the value as data", async ([shell, file, command], { skip }) => {
    if (file === undefined) return skip();
    const cwd = mkdtempSync(join(tmpdir(), "mm-secret-refs-"));
    try {
      const refs = new SecretReferences({ lookups: [environmentLookup({ DEMO_TOKEN: HOSTILE })] });
      const prepared = await refs.prepare({ command, shell }, { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot });
      if (!prepared.ok) throw new Error(prepared.error.message);
      const args = shell === "powershell" ? ["-NoProfile", "-NonInteractive", "-c", prepared.value.command ?? ""] : ["-c", prepared.value.command ?? ""];
      const out = spawnSync(file, args, { cwd, env: prepared.value.env, encoding: "utf8" });
      // Single quotes keep the shell's variable literal, as the shell's rules say.
      expect(out.stdout).toBe(`${HOSTILE}|single ${shell === "posix" ? "${DEMO_TOKEN}" : "$env:DEMO_TOKEN"}`);
      expect(readdirSync(cwd)).toEqual([]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("fill in arguments and environment entries of processes started without a shell", async () => {
    const refs = new SecretReferences({ lookups: [environmentLookup({ GH: VALUE })] });
    const spec = { args: ["-e", "process.stdout.write(process.argv[1] + ' ' + process.env.GITHUB_TOKEN)", "--", "user:$env:GH"], env: { GITHUB_TOKEN: "Bearer $env:GH" } };
    const prepared = await refs.prepare(spec, { PATH: process.env.PATH });
    if (!prepared.ok) throw new Error(prepared.error.message);
    expect(await run(prepared.value)).toBe(`user:${VALUE} Bearer ${VALUE}`);
    expect(spec).toEqual({ args: ["-e", "process.stdout.write(process.argv[1] + ' ' + process.env.GITHUB_TOKEN)", "--", "user:$env:GH"], env: { GITHUB_TOKEN: "Bearer $env:GH" } });
  });

  it("look in the keychain first (env:NAME), then the environment", async () => {
    const refs = new SecretReferences({ lookups: [keychainLookup(keychain({ "env:SHARED": "from-keychain-1" })), environmentLookup({ SHARED: "from-env-2", ONLY_ENV: "from-env-3" })] });
    const prepared = await refs.prepare({ env: { A: "$env:SHARED", B: "$env:ONLY_ENV" } }, {});
    expect(prepared.ok && prepared.value.env).toEqual({ A: "from-keychain-1", B: "from-env-3" });
  });

  it("fail by name, without the value or a process, when a reference isn't set or the keychain is locked", async () => {
    const missing = await new SecretReferences({ lookups: [environmentLookup({ EMPTY: "" })] }).prepare({ command: "echo $env:NOPE $env:EMPTY", shell: "posix" });
    expect(missing).toEqual({ ok: false, error: { kind: "missing", name: "NOPE", message: "$env:NOPE isn't set: there's no keychain entry env:NOPE and no NOPE in the Core's environment." } });
    const locked = await new SecretReferences({ lookups: [keychainLookup(keychain({}, true)), environmentLookup({ X: VALUE })] }).prepare({ args: ["$env:X"] });
    expect(locked).toMatchObject({ ok: false, error: { kind: "unavailable", name: "X" } });
    expect(JSON.stringify(locked)).not.toContain(VALUE);
  });

  it("resolve again for every process: a changed value is picked up, and nothing is cached", async () => {
    const env: Record<string, string> = { ROTATING: "first-value-1" };
    const refs = new SecretReferences({ lookups: [environmentLookup(env)] });
    const first = await refs.prepare({ env: { V: "$env:ROTATING" } }, {});
    env.ROTATING = "second-value-2";
    const second = await refs.prepare({ env: { V: "$env:ROTATING" } }, {});
    expect([first.ok && first.value.env.V, second.ok && second.value.env.V]).toEqual(["first-value-1", "second-value-2"]);
  });
});
