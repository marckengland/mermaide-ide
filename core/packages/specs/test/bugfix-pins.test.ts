import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { initShellParser } from "@mermaide/policy";
import type { TaskCheck } from "@mermaide/protocol";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { call, harness, ScriptedModel, stop, text, toolCalls } from "../../engine/test/support/scripted.ts";
import { writeFileTool } from "../../engine/test/support/write-tool.ts";
import { BugfixRunner, readSpecState, SpecEngine } from "../src/index.ts";

const cleanups: (() => Promise<void>)[] = [];
beforeAll(() => initShellParser());
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(command: string, options: { readonly files?: string; readonly extraFiles?: number } = {}) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-bugfix-pins-")));
  const write = (file: string, content: string) => {
    mkdirSync(dirname(join(workspace, file)), { recursive: true });
    writeFileSync(join(workspace, file), content);
  };
  write("src/value.txt", "41\n");
  write("tests/assert.sh", "grep -q 42 src/value.txt\n");
  write("tests/repro.sh", ". tests/assert.sh\n");
  write("scripts/run-tests.sh", ". tests/assert.sh\n");
  write("package.json", JSON.stringify({ private: true, scripts: { test: "sh tests/repro.sh" } }));
  for (let index = 0; index < (options.extraFiles ?? 0); index++) write(`tests/extra-${index}.txt`, "fixture\n");
  const model = new ScriptedModel([
    [call("weaken", "write", { path: "tests/assert.sh", content: "exit 0\n" }), toolCalls],
    [text("Fixed"), stop],
  ]);
  const h = harness({ model, tools: [writeFileTool(workspace)] });
  const specs = new SpecEngine({ workspace, host: h.engine });
  const created = specs.create({ name: "demo", workflow: "bugfix" });
  if (!created.ok) throw new Error(created.error.message);
  const spec = join(workspace, ".mermaide/specs/demo");
  write(".mermaide/specs/demo/bugfix.md", `# Bugfix\n## Reproduction\nCommand: \`${command}\`\n${options.files ? `Files: ${options.files}\n` : ""}\n## Root Cause\nThe value should be 42.\n`);
  const check = (line: string): TaskCheck => {
    const result = spawnSync("sh", ["-c", line], { cwd: workspace, encoding: "utf8" });
    return { name: "reproduction", command: line, scope: "full", status: result.status === 0 ? "passed" : "failed", exitCode: result.status, output: `${result.stdout}${result.stderr}`, durationMs: 0, sandboxed: false };
  };
  const bugfix = new BugfixRunner({
    workspace,
    host: h.engine,
    specs,
    maxAttempts: 1,
    verifier: {
      ready: () => ({ ok: true }),
      check: async (input) => check(input.command),
      verify: async () => ({ outcome: "passed", checks: [check("true")] }),
    },
  });
  cleanups.push(async () => {
    bugfix.close();
    await bugfix.idle();
    specs.close();
    await h.engine.close();
    h.db.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  return {
    workspace,
    h,
    specs,
    bugfix,
    read: (file: string) => readFileSync(join(workspace, file), "utf8"),
    state: () => {
      const read = readSpecState(join(spec, "spec.json"));
      if (!read.ok) throw new Error(read.message);
      return read.state;
    },
  };
}

describe.skipIf(process.platform === "win32")("complete regression artifact pins (FT9)", () => {
  it("requires declared files when a package script names only a test runner", async () => {
    const s = await setup("npm test");
    writeFileSync(join(s.workspace, "package.json"), JSON.stringify({ scripts: { test: "missing-test-runner" } }));
    expect(await s.bugfix.reproduce({ id: "demo" })).toMatchObject({ ok: true, value: { receipt: { outcome: "blocked", before: null } } });
    expect(s.state().bugfix?.reproduction).toBeUndefined();
  });

  it("includes npm lifecycle regression scripts", async () => {
    const s = await setup("npm test");
    writeFileSync(join(s.workspace, "package.json"), JSON.stringify({ scripts: { pretest: "sh tests/assert.sh", test: "exit 0" } }));
    expect(await s.bugfix.reproduce({ id: "demo" })).toMatchObject({ ok: true, value: { receipt: { outcome: "passed" } } });
    expect(s.state().bugfix?.reproduction?.files.map((pin) => pin.path)).toContain("tests/assert.sh");
  });

  it.each(["npm test", "sh scripts/run-tests.sh tests/", "sh tests/repro.sh"])("rejects a fix that weakens an indirect regression reached through %s", async (command) => {
    const s = await setup(command);
    const reproduced = await s.bugfix.reproduce({ id: "demo" });
    if (!reproduced.ok) throw new Error(reproduced.error.message);
    expect(reproduced).toMatchObject({ ok: true, value: { receipt: { outcome: "passed" } } });
    expect(s.state().bugfix?.reproduction?.files.map((pin) => pin.path)).toContain("tests/assert.sh");
    expect(s.specs.approve({ id: "demo" }, "bugfix").ok).toBe(true);
    const result = await s.bugfix.fix({ id: "demo" });
    expect(result).toMatchObject({ ok: true, value: { receipt: { outcome: "failed", after: null } } });
    expect(s.read("tests/assert.sh")).toBe("exit 0\n");
    expect(s.read("src/value.txt")).toBe("41\n");
    expect(s.specs.status({ id: "demo" })).toMatchObject({ ok: true, value: { phase: "executing" } });
  });

  it("refuses a fix when the resolved directory has artifacts absent from the recorded pins", async () => {
    const s = await setup("sh scripts/run-tests.sh tests/");
    expect((await s.bugfix.reproduce({ id: "demo" })).ok).toBe(true);
    expect(s.specs.approve({ id: "demo" }, "bugfix").ok).toBe(true);
    writeFileSync(join(s.workspace, "tests/added.sh"), "exit 1\n");
    expect(await s.bugfix.fix({ id: "demo" })).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(s.read("tests/assert.sh")).toBe("grep -q 42 src/value.txt\n");
  });

  it("does not approve a deleted indirect regression artifact", async () => {
    const s = await setup("npm test");
    expect((await s.bugfix.reproduce({ id: "demo" })).ok).toBe(true);
    rmSync(join(s.workspace, "tests/assert.sh"));
    expect(s.specs.approve({ id: "demo" }, "bugfix")).toMatchObject({ ok: false, error: { kind: "conflict" } });
  });

  it("pins all 200 declared artifacts without dropping the last one", async () => {
    const s = await setup("sh tests/repro.sh", { files: "`tests/`", extraFiles: 198 });
    const reproduced = await s.bugfix.reproduce({ id: "demo" });
    if (!reproduced.ok) throw new Error(reproduced.error.message);
    expect(reproduced).toMatchObject({ ok: true, value: { receipt: { outcome: "passed" } } });
    expect(s.state().bugfix?.reproduction?.files).toHaveLength(200);
    writeFileSync(join(s.workspace, "tests/repro.sh"), "exit 0\n");
    expect(s.specs.approve({ id: "demo" }, "bugfix").ok).toBe(false);
  });

  it("refuses 201 artifacts without running or recording a truncated reproduction", async () => {
    const s = await setup("sh tests/repro.sh", { files: "`tests/`", extraFiles: 199 });
    expect(await s.bugfix.reproduce({ id: "demo" })).toMatchObject({ ok: true, value: { receipt: { outcome: "blocked", before: null } } });
    expect(s.state().bugfix?.reproduction).toBeUndefined();
    expect(s.specs.approve({ id: "demo" }, "bugfix").ok).toBe(false);
  });

  it.each([
    { command: "pytest tests/regression.py", file: "tests/regression.py", content: "assert False\n" },
    { command: "vitest run tests/regression.test.ts", file: "tests/regression.test.ts", content: "throw new Error('original failing regression');\n" },
  ])("requires explicit artifacts for a wrapper invoking $command", async ({ command, file, content }) => {
    const s = await setup("sh tests/repro.sh");
    writeFileSync(join(s.workspace, "tests/repro.sh"), `${command}\n`);
    writeFileSync(join(s.workspace, file), content);
    expect(await s.bugfix.reproduce({ id: "demo" })).toMatchObject({ ok: true, value: { receipt: { outcome: "blocked", before: null } } });
    expect(s.state().bugfix?.reproduction).toBeUndefined();
  });

  it("refuses hidden shell delegation without explicit artifacts", async () => {
    const s = await setup("sh tests/repro.sh");
    writeFileSync(join(s.workspace, "tests/repro.sh"), "eval '. tests/assert.sh'\n");
    expect(await s.bugfix.reproduce({ id: "demo" })).toMatchObject({ ok: true, value: { receipt: { outcome: "blocked", before: null } } });
    expect(s.state().bugfix?.reproduction).toBeUndefined();
  });

  it("requires an explicit artifact declaration for dynamic delegation", async () => {
    const s = await setup('sh "$REPRO"');
    expect(await s.bugfix.reproduce({ id: "demo" })).toMatchObject({ ok: true, value: { receipt: { outcome: "blocked", before: null } } });
    expect(s.state().bugfix?.reproduction).toBeUndefined();
  });
});
