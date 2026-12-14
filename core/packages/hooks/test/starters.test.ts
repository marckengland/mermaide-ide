// Task 4.6 (R5.8): the three starter quality gates, filled in from a fixture `.mermaide/project.json`,
// pass the v1 hooks schema, load in the hooks engine, and do their jobs when they run for real
// (sandboxed /bin/sh): the post-edit checks send failures back as feedback and run the edited
// file's related tests, the Stop gate keeps the turn going while tests fail, and the pre-write
// gate blocks secrets and protected paths. Project commands come from project.json when it's
// valid, else from package.json scripts and Makefile targets.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NO_HOOK_CAUSE } from "@mermaide/engine";
import { afterAll, describe, expect, it } from "vitest";
import { hookEntryIssues, projectCommands, starterGates, type ProjectCommands } from "../src/index.ts";
import { hookItem, SECRET, setup } from "./support.ts";

const env = await setup();
afterAll(() => rmSync(env.base, { recursive: true, force: true }));

let n = 0;
function workspace(files: Readonly<Record<string, string>>): string {
  const dir = join(env.base, `project-${++n}`);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** The gates as hook items, the way `.mermaide/hooks/quality-gates.json` is loaded. */
const load = (project: ProjectCommands) => {
  const gates = starterGates(project);
  return { gates, engine: env.engine([hookItem("quality-gates", gates.flatMap((gate) => (gate.hook ? [{ ...gate.hook }] : [])))]) };
};
const write = (path: string, content: string) => ({ trigger: "PreToolUse" as const, sessionId: "ses_test", cause: NO_HOOK_CAUSE, toolName: "write", toolInput: { path, content } });

describe("project commands", () => {
  it("reads a valid project.json, and falls back to package.json scripts and Makefile targets", () => {
    const fromFile = workspace({ ".mermaide/project.json": JSON.stringify({ version: 1, build: "make all", test: "npm test --", typecheck: "npx tsc --noEmit", lint: "npm run lint" }), "package.json": JSON.stringify({ scripts: { test: "vitest" }, devDependencies: { vitest: "4.1.11" } }) });
    expect(projectCommands(fromFile)).toEqual({ source: "project.json", files: [join(fromFile, ".mermaide", "project.json")], problem: null, commands: { build: "make all", test: "npm test --", typecheck: "npx tsc --noEmit", lint: "npm run lint", testRelated: "npx vitest related --run {files}" } });

    const detected = workspace({ "package.json": JSON.stringify({ scripts: { lint: "eslint .", test: "jest", build: "tsc" }, devDependencies: { jest: "30.0.0", typescript: "6.0.3" } }), "tsconfig.json": "{}", "pnpm-lock.yaml": "", Makefile: "check:\n\ttrue\nlint:\n\ttrue\n" });
    expect(projectCommands(detected)).toMatchObject({ source: "detected", commands: { build: "pnpm run build", test: "pnpm test --", typecheck: "pnpm exec tsc --noEmit", lint: "pnpm run lint", testRelated: "pnpm exec jest --findRelatedTests {files}" } });

    const make = workspace({ Makefile: "test:\n\tgo test ./...\nlint: vet\n\tgolangci-lint run\nX := 1\n" });
    expect(projectCommands(make)).toMatchObject({ source: "detected", commands: { test: "make test", lint: "make lint" } });
    expect(projectCommands(make).commands.typecheck).toBeUndefined();

    // npm's placeholder test script isn't a test command; a broken project.json is reported and skipped.
    const broken = workspace({ ".mermaide/project.json": JSON.stringify({ tests: "x" }), "package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) });
    const commands = projectCommands(broken);
    expect(commands.source).toBe("none");
    expect(commands.problem).toContain("doesn't match its schema");
  });
});

describe.skipIf(process.platform === "win32")("starter quality gates", () => {
  const fixture = workspace({ ".mermaide/project.json": JSON.stringify({ version: 1, test: "sh ./test.sh", typecheck: "sh ./typecheck.sh", lint: "echo lint ok" }) });
  const project = projectCommands(fixture);

  it("are filled in from project.json and pass the v1 hooks schema", () => {
    const gates = starterGates(project);
    expect(gates.map((gate) => [gate.id, gate.hook?.trigger, gate.hook?.matcher ?? null, gate.unavailable])).toEqual([
      ["post-edit-checks", "PostToolUse", "^(write|edit)$", null],
      ["stop-tests", "Stop", null, null],
      ["pre-write-secrets", "PreToolUse", "^(write|edit)$", null],
    ]);
    for (const gate of gates) expect(hookEntryIssues(gate.hook)).toEqual([]);
    expect(gates[0]?.hook?.action).toMatchObject({ type: "command", command: expect.stringContaining("( echo lint ok ) && ( sh ./typecheck.sh )") });
    expect(gates[1]?.hook?.action).toMatchObject({ command: expect.stringContaining("( sh ./test.sh )") });
    // Without commands, the two that need them say why; the secret scan needs none.
    const none = starterGates({ source: "none", files: [], commands: {}, problem: null });
    expect(none.map((gate) => gate.hook === null)).toEqual([true, true, false]);
    expect(none[0]?.unavailable).toContain("project.json");
  });

  it("post-edit checks: lint and typecheck failures go back to the agent, and related tests get the edited file", async () => {
    writeFileSync(join(env.ws, "typecheck.sh"), "echo 'src/a.ts(3,1): error TS2322' >&2; exit 1\n");
    const { engine } = load({ ...project, commands: { lint: "echo lint ok", typecheck: "sh ./typecheck.sh" } });
    const post = { trigger: "PostToolUse" as const, sessionId: "ses_test", cause: NO_HOOK_CAUSE, toolName: "write", toolInput: { path: "src/a.ts", content: "x" }, toolResponse: { output: "ok", isError: false } };
    const failed = await engine.fire(post);
    expect(failed.fired).toEqual(["hook:quality-gates/Check each agent edit"]);
    expect(failed.feedback[0]).toContain("The project's checks failed after this edit:");
    expect(failed.feedback[0]).toContain("error TS2322");

    writeFileSync(join(env.ws, "typecheck.sh"), "exit 0\n");
    const related = load({ ...project, commands: { typecheck: "sh ./typecheck.sh", testRelated: "echo {files} > related.txt" } }).engine;
    expect(await related.fire(post)).toMatchObject({ feedback: [] });
    expect(readFileSync(join(env.ws, "related.txt"), "utf8")).toBe("src/a.ts\n");
    // Other tools don't run the checks.
    expect((await related.fire({ ...post, toolName: "read" })).fired).toEqual([]);
  });

  it("the Stop gate keeps the turn going while tests fail, with the failures", async () => {
    const { engine } = load(project);
    writeFileSync(join(env.ws, "test.sh"), "echo 'FAIL src/a.test.ts > adds'; exit 1\n");
    const failing = await engine.fire({ trigger: "Stop", sessionId: "ses_test", cause: NO_HOOK_CAUSE });
    expect(failing.block?.reason).toContain("Tests are failing. Fix them before you finish:");
    expect(failing.block?.reason).toContain("FAIL src/a.test.ts > adds");
    writeFileSync(join(env.ws, "test.sh"), "echo ok\n");
    expect((await engine.fire({ trigger: "Stop", sessionId: "ses_test", cause: NO_HOOK_CAUSE })).block).toBeNull();
  });

  it("the pre-write gate blocks secrets and protected paths, and lets other writes through", async () => {
    const { engine } = load(project);
    const secret = await engine.fire(write("src/config.ts", `export const key = "${SECRET}";`));
    expect(secret.block?.reason).toContain("looks like a secret");
    const key = await engine.fire(write("deploy/id_rsa", "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n"));
    expect(key.block?.reason).toContain("looks like a secret");
    for (const path of [".env", "config/.env.local", ".git/config", ".mermaide/permissions.yaml", "certs/server.pem"]) {
      expect((await engine.fire(write(path, "A=1"))).block?.reason, path).toContain("protected file");
    }
    for (const path of ["src/env.ts", "docs/.envrc.md", "src/keyboard.ts"]) {
      expect((await engine.fire(write(path, "export const env = process.env.API_KEY;"))).block, path).toBeNull();
    }
  });
});
