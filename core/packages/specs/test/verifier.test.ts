// The spec task verifier (task 5.5, R3.5) for real: a fixture workspace with shell scripts for
// the project's commands, project.json confirmed through the ProjectService, the permission
// policy from the workspace's permissions.yaml, and the hook command runner under the OS sandbox.
// POSIX shell lines, so skipped on Windows (backlog: the verifier under PowerShell).
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { CommandRunner } from "@mermaide/hooks";
import { environmentLookup, floorContext, PolicyEngine, Redactor, SecretReferences } from "@mermaide/policy";
import { ProjectService } from "@mermaide/project";
import { profileFromFloors, Sandbox } from "@mermaide/sandbox";
import { afterAll, describe, expect, it } from "vitest";
import { failureSummary, Verifier, verifierSteps, type VerifierAsk, type VerifierOptions } from "../src/index.ts";

// A GitHub token shape, which the gitleaks rules find.
const SECRET = "ghp_0123456789abcdefghijABCDEFGHIJ012345";
const git = { defaultBranches: () => ["main"], currentBranch: () => null };
// On Linux the sandbox gives every process a private /tmp, so the workspaces live under home there.
const base = realpathSync.native(mkdtempSync(join(process.platform === "linux" ? homedir() : tmpdir(), "mermaide-verifier-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const sandbox = await Sandbox.detect();

const SCRIPTS: Readonly<Record<string, string>> = {
  "ok.sh": 'echo "$(basename "$0") ok $*"\n',
  "fail.sh": 'echo "checking"\necho "src/a.ts:3: expected 2, got 3" >&2\nexit 1\n',
  "secret.sh": `echo "token is ${SECRET}"\nexit 1\n`,
  "slow.sh": "sleep 30\n",
  "noisy.sh": 'i=0\nwhile [ $i -lt 2000 ]; do echo "line $i of noise"; i=$((i+1)); done\necho "last line"\nexit 1\n',
};
const PERMISSIONS = ["version: 1", "rules:", "  - { kind: shell, pattern: 'sh scripts/*', decision: allow }", "  - { kind: shell, pattern: 'curl *', decision: deny, reason: no network from checks }"].join("\n");

let count = 0;
interface Fixture {
  readonly ws: string;
  readonly project: ProjectService;
  /** How many commands reached the runner. */
  readonly ran: string[];
  verifier(extra?: Partial<VerifierOptions>): Verifier;
}

/** A workspace with the scripts and permissions.yaml, and project.json confirmed (or only written). */
async function fixture(project: Record<string, unknown>, options: { readonly confirm?: boolean } = {}): Promise<Fixture> {
  const ws = join(base, `ws${(count += 1)}`);
  const temp = join(base, `tmp${count}`);
  for (const dir of [join(ws, "scripts"), join(ws, ".mermaide"), temp]) mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(SCRIPTS)) {
    writeFileSync(join(ws, "scripts", name), text);
    chmodSync(join(ws, "scripts", name), 0o755);
  }
  writeFileSync(join(ws, ".mermaide", "permissions.yaml"), `${PERMISSIONS}\n`);
  const service = new ProjectService({ workspace: ws });
  const text = `${JSON.stringify({ version: 1, ...project }, null, 2)}\n`;
  if (options.confirm === false) writeFileSync(join(ws, ".mermaide", "project.json"), text);
  else service.save({ text, baseSha256: null });
  const policy = await PolicyEngine.create({ workspace: ws, userConfigDir: join(base, `user${count}`), git, tempDirs: [temp] });
  const floors = floorContext({ workspace: ws, tempDirs: [temp], git });
  const redactor = new Redactor();
  const runner = new CommandRunner({ sandbox, profile: () => profileFromFloors(floors, { toolCaches: false }), secrets: new SecretReferences({ lookups: [environmentLookup({})], known: redactor }), env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  const ran: string[] = [];
  return {
    ws,
    project: service,
    ran,
    verifier: (extra = {}) =>
      new Verifier({
        workspace: ws,
        project: service,
        policy,
        run: (input) => {
          ran.push(input.command);
          return runner.run(input);
        },
        redact: (value) => redactor.redact(value).text,
        ...extra,
      }),
  };
}

describe.skipIf(process.platform === "win32")("the verifier", () => {
  it("passes when build, the linked tests, typecheck, and lint pass, running each in the workspace in order", async () => {
    const env = await fixture({ build: "sh scripts/ok.sh build", test: "sh scripts/ok.sh test", testFilter: '{test} --grep "{pattern}"', typecheck: "sh scripts/ok.sh tsc", lint: "sh scripts/ok.sh lint" });
    const result = await env.verifier().verify({ pattern: "parser|writer" });
    expect(result.outcome).toBe("passed");
    expect(env.ran).toEqual(["sh scripts/ok.sh build", 'sh scripts/ok.sh test --grep "parser|writer"', "sh scripts/ok.sh tsc", "sh scripts/ok.sh lint"]);
    expect(result.checks.map((check) => [check.name, check.scope, check.status, check.exitCode])).toEqual([
      ["build", "full", "passed", 0],
      ["test", "linked", "passed", 0],
      ["typecheck", "full", "passed", 0],
      ["lint", "full", "passed", 0],
    ]);
    expect(result.checks[1]?.output).toBe("ok.sh ok test --grep parser|writer");
    expect(result.checks.every((check) => check.sandboxed === sandbox.status().available)).toBe(true);
  });

  it("fails on a failing test and lint, with every check's result and a summary for the model", async () => {
    const env = await fixture({ build: "sh scripts/ok.sh build", test: "sh scripts/fail.sh", lint: "sh scripts/fail.sh lint" });
    const result = await env.verifier().verify();
    expect(result.outcome).toBe("failed");
    expect(result.checks.map((check) => [check.name, check.scope, check.status])).toEqual([
      ["build", "full", "passed"],
      ["test", "full", "failed"],
      ["typecheck", "full", "skipped"],
      ["lint", "full", "failed"],
    ]);
    expect(result.checks[1]).toMatchObject({ exitCode: 1, output: "checking\nsrc/a.ts:3: expected 2, got 3" });
    if (result.outcome !== "failed") return;
    expect(result.summary).toContain("Verification failed. build: passed, test: failed (exit code 1), typecheck: skipped, lint: failed (exit code 1).");
    expect(result.summary).toContain("test: `sh scripts/fail.sh` failed (exit code 1)\n<untrusted_context>\nchecking\nsrc/a.ts:3: expected 2, got 3\n</untrusted_context>");
    expect(result.summary).not.toContain("build: `");
  });

  it("stops after a failed build, and redacts secrets in the output", async () => {
    const env = await fixture({ build: "sh scripts/secret.sh", test: "sh scripts/ok.sh test", lint: "sh scripts/ok.sh lint" });
    const result = await env.verifier().verify();
    expect(result.outcome).toBe("failed");
    expect(env.ran).toEqual(["sh scripts/secret.sh"]);
    expect(result.checks.map((check) => check.status)).toEqual(["failed", "skipped", "skipped", "skipped"]);
    expect(result.checks[1]?.output).toBe("Not run: the build didn't pass.");
    expect(result.checks[0]?.output).toMatch(/^token is \[redacted:[^\]]+\]$/);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("stops a check at its timeout and cuts long output to its end", async () => {
    const env = await fixture({ test: "sh scripts/slow.sh", lint: "sh scripts/noisy.sh" });
    const started = Date.now();
    const result = await env.verifier({ timeoutSec: { test: 1 }, maxOutputChars: 500 }).verify();
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result.outcome).toBe("failed");
    expect(result.checks[1]).toMatchObject({ name: "test", status: "timeout", exitCode: 124, output: "Timed out after 1 s and was stopped." });
    const lint = result.checks[3];
    expect(lint?.status).toBe("failed");
    expect(lint?.output).toMatch(/^… \[\d+ characters of output left out\] …\n/);
    expect(lint?.output.endsWith("line 1999 of noise\nlast line")).toBe(true);
    expect(lint?.output.length).toBeLessThan(600);
  });

  it("fails closed when project.json isn't confirmed, or changed since: nothing runs", async () => {
    const env = await fixture({ build: "sh scripts/ok.sh build" }, { confirm: false });
    const result = await env.verifier().verify();
    expect(result).toEqual({ outcome: "blocked", checks: [], reason: ".mermaide/project.json hasn't been confirmed. Review its commands before they run." });
    const confirmed = await fixture({ build: "sh scripts/ok.sh build" });
    writeFileSync(join(confirmed.ws, ".mermaide", "project.json"), `${JSON.stringify({ version: 1, build: "sh scripts/fail.sh" })}\n`);
    expect(await confirmed.verifier().verify()).toMatchObject({ outcome: "blocked", reason: expect.stringContaining("changed since it was confirmed") });
    expect([...env.ran, ...confirmed.ran]).toEqual([]);
  });

  it("is blocked by a policy deny, and runs nothing after it", async () => {
    const env = await fixture({ build: "sh scripts/ok.sh build", test: "curl https://example.com/tests", lint: "sh scripts/ok.sh lint" });
    const result = await env.verifier().verify();
    expect(result.outcome).toBe("blocked");
    expect(env.ran).toEqual(["sh scripts/ok.sh build"]);
    expect(result.checks.map((check) => check.status)).toEqual(["passed", "denied", "skipped", "skipped"]);
    expect(result.checks[1]?.output).toContain("Denied by the permission policy");
    if (result.outcome === "blocked") expect(result.reason).toContain("The test command wasn't allowed to run");
  });

  it("sends a command the policy asks about to approve, and refuses it without an answer", async () => {
    const project = { build: "printf built" };
    const asks: VerifierAsk[] = [];
    const denied = await (await fixture(project)).verifier().verify();
    expect(denied.outcome).toBe("blocked");
    expect(denied.checks[0]?.output).toMatch(/^Not run: it needs approval, and there's no one to ask/);
    const refused = await (await fixture(project)).verifier({ approve: async (ask) => (asks.push(ask), { kind: "refused", reason: "the user denied it" }) }).verify({ sessionId: "ses_1", task: { spec: "demo", id: "1.1" } });
    expect(refused.checks[0]).toMatchObject({ status: "denied", output: expect.stringMatching(/^Not run: the user denied it/) });
    const env = await fixture(project);
    const allowed = await env.verifier({ approve: async () => ({ kind: "allowed" }) }).verify();
    expect(allowed.outcome).toBe("passed");
    expect(env.ran).toEqual(["printf built"]);
    expect(asks).toEqual([expect.objectContaining({ check: "build", command: "printf built", sessionId: "ses_1", task: { spec: "demo", id: "1.1" } })]);
    // Stopped while it waited: nothing ran, and the verification is stopped, not blocked.
    const stopped = await (await fixture(project)).verifier({ approve: async () => ({ kind: "stopped" }) }).verify();
    expect(stopped.outcome).toBe("stopped");
  });

  it("is skipped when project.json configures no checks", async () => {
    const env = await fixture({ format: "sh scripts/ok.sh fmt" });
    expect(await env.verifier().verify()).toMatchObject({ outcome: "skipped", checks: [{ status: "skipped" }, { status: "skipped" }, { status: "skipped" }, { status: "skipped" }] });
  });
});

describe("verifierSteps", () => {
  const commands = { test: "npx vitest run", testFilter: '{test} -t "{pattern}"' };
  it("fills testFilter with a safe pattern, and runs the whole test command otherwise", () => {
    expect(verifierSteps(commands, "tasks parser")[1]).toEqual({ name: "test", command: 'npx vitest run -t "tasks parser"', scope: "linked" });
    for (const pattern of [null, undefined, 'a"; rm -rf ~; "', "$(id)", "`id`", "a\nb", "-rf", "x\\y", "a;b", "a&b"]) expect(verifierSteps(commands, pattern)[1]).toEqual({ name: "test", command: "npx vitest run", scope: "full" });
    expect(verifierSteps({ test: "npx vitest run" }, "parser")[1]).toMatchObject({ scope: "full" });
    // A filter that needs `{test}` without a test command can't be filled.
    expect(verifierSteps({ testFilter: '{test} -t "{pattern}"' }, "parser")[1]).toEqual({ name: "test", command: undefined, scope: "full" });
  });
  it("summarizes a check that couldn't run", () => {
    expect(failureSummary([{ name: "build", command: "make", scope: "full", status: "error", exitCode: null, durationMs: 0, output: "", sandboxed: false }])).toContain("build: `make` couldn't run\n<untrusted_context>\n(no output)\n</untrusted_context>");
  });
});
