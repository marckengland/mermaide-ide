import { spawn, execFileSync } from "node:child_process";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { startCore, type Cleanup, type FakeReply } from "./support/live-core.ts";
import { workspaceHash, runFilePath } from "../../../../core/packages/cli/src/runfile.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const main = resolve("core/packages/cli/src/main.ts");
async function fixture(replies: readonly FakeReply[] = [{ pieces: ["CI reply"], pauseMs: 0 }], files?: Record<string, string>) {
  const core = await startCore(cleanups, { replies, ...(files ? { files } : {}), models: api => `version: 1\nproviders:\n  fake: { sdk: openai-compatible, api: '${api}', env: [FAKE_API_KEY] }\nmodels:\n  fake/model: { contextWindow: 100000, maxOutput: 100, price: { input: 2, output: 8 } }\nroles:\n  default: [fake/model]\n` });
  const root = dirname(core.workspace), dataDir = join(root, "data"), policy = join(root, "ci.yaml");
  writeFileSync(policy, "version: 1\nrules:\n  - { kind: write, pattern: 'src/**', decision: allow }\n  - { kind: shell, pattern: '**', decision: allow }\n");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(root, "home"), USERPROFILE: join(root, "home"), MERMAIDE_CONFIG_DIR: join(root, "config"), MERMAIDE_MODELS_FILE: join(root, "models.yaml"), FAKE_API_KEY: "sk-fake", MERMAIDE_DEFAULT_MODEL: "", MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" };
  async function run(input: string[], budget = "1", extra: string[] = [], signalAfter?: number) {
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [main, "run", ...input, "--policy", policy, "--budget", budget, "--workspace", core.workspace, "--data-dir", dataDir, "--json", "--timeout", "15", ...extra], { env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = ""; child.stdout.on("data", data => { stdout += String(data); }); child.stderr.on("data", data => { stderr += String(data); });
      const timeout = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("CLI fixture exceeded 25 seconds")); }, 25000);
      const stop = signalAfter ? setTimeout(() => child.kill("SIGTERM"), signalAfter) : undefined;
      child.once("error", reject); child.once("exit", code => { clearTimeout(timeout); clearTimeout(stop); resolve({ code, stdout, stderr }); });
    });
  }
  return { ...core, dataDir, policy, env, run };
}
it.skipIf(process.platform === "win32")("refuses an existing owner, then prints one JSON reply with exact cost and closes its owned Core", async () => {
  const h = await fixture();
  const refused = await h.run(["--prompt", "hello"]); expect(refused.code).toBe(3); expect(JSON.parse(refused.stdout).cost).toEqual({ usd: null, complete: false }); expect(h.bodies).toHaveLength(0); expect(h.bridge.state.kind).toBe("healthy");
  await h.bridge.dispose();
  const success = await h.run(["--prompt", "hello"]);
  expect(success.code, success.stderr + success.stdout).toBe(0);
  const result = JSON.parse(success.stdout); expect(result).toMatchObject({ version: 1, outcome: "success", output: "CI reply", cost: { usd: 0.000084, complete: true } });
  expect(success.stdout.trim().split("\n")).toHaveLength(1); expect(h.bodies).toHaveLength(1);
  expect(existsSync(runFilePath(h.dataDir, workspaceHash(h.workspace)))).toBe(false);
}, 45000);
it.skipIf(process.platform === "win32")("blocks zero-budget dispatch and executes shared commands without model requests", async () => {
  const h = await fixture(); await h.bridge.dispose();
  const stopped = await h.run(["--prompt", "hello"], "0");
  expect(stopped.code, stopped.stderr + stopped.stdout).toBe(2); expect(JSON.parse(stopped.stdout)).toMatchObject({ outcome: "stopped", cost: { usd: 0, complete: true } }); expect(h.bodies).toHaveLength(0);
  const command = await h.run(["--command", "/context"], "0"); expect(command.code, command.stdout + command.stderr).toBe(0); expect(JSON.parse(command.stdout).output).toBeTruthy(); expect(h.bodies).toHaveLength(0);
}, 45000);
it.skipIf(process.platform === "win32")("stops on a real permission card without answering or writing the requested file", async () => {
  const h = await fixture([{ pieces: [], pauseMs: 0, toolCalls: [{ id: "ask-write", name: "write", args: { path: "notes.txt", content: "should not exist" } }] }]);
  writeFileSync(h.policy, "version: 1\ndefaults:\n  write: ask\n"); await h.bridge.dispose();
  const stopped = await h.run(["--prompt", "Write notes.txt"]);
  expect(stopped.code, stopped.stdout + stopped.stderr).toBe(2); expect(JSON.parse(stopped.stdout).outcome).toBe("stopped"); expect(existsSync(join(h.workspace, "notes.txt"))).toBe(false); expect(h.bodies).toHaveLength(1);
}, 45000);
it.skipIf(process.platform === "win32")("uses fresh operation receipts for a verified spec task and returns nonzero for failed verification", async () => {
  const files = {
    '.mermaide/specs/demo/requirements.md': '# Requirements\n### Requirement 1: Value\n#### Acceptance Criteria\n1. THE Demo SHALL retain the existing value.\n',
    '.mermaide/specs/demo/design.md': '# Design\n## Value (R1.1)\nRetain the value.\n',
    '.mermaide/specs/demo/tasks.md': '- [ ] 1. Verify the existing implementation\n  - _Requirements: 1.1_\n- [ ] 2. Verify again\n  - _Requirements: 1.1_\n',
    '.mermaide/specs/demo/spec.json': JSON.stringify({ version: 1, workflow: 'requirements-first', phase: 'executing', approvals: { requirements: null, design: null, tasks: null } }),
  };
  const h = await fixture(undefined, files);
  const git = (...args: string[]) => execFileSync('git', ['-C', h.workspace, ...args], { env: { ...h.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@invalid');
  const project = await h.bridge.call('saveProject', { body: { text: JSON.stringify({ version: 1, test: 'node --version', build: 'node --version' }), baseSha256: null } }); if (!project.ok) throw new Error(project.error.message);
  git('add', '.'); git('commit', '-m', 'fixture baseline'); await h.bridge.dispose();
  const good = await h.run(['--task', 'demo:1']); expect(good.code, good.stdout + good.stderr).toBe(0); expect(JSON.parse(good.stdout)).toMatchObject({ verification: 'passed', outcome: 'success' });
  expect(readFileSync(join(h.workspace, '.mermaide/specs/demo/tasks.md'), 'utf8')).toContain('- [x] 1.');
}, 45000);
it.skipIf(process.platform === "win32")("returns exit 1 for failed project verification and leaves the task unchecked", async () => {
  const h = await fixture(undefined, {
    '.mermaide/specs/demo/requirements.md': '# Requirements\n### Requirement 1: Check\n#### Acceptance Criteria\n1. THE Demo SHALL pass verification.\n',
    '.mermaide/specs/demo/design.md': '# Design\n## Check (R1.1)\nUse the verifier.\n',
    '.mermaide/specs/demo/tasks.md': '- [ ] 1. Verify implementation\n  - _Requirements: 1.1_\n',
    '.mermaide/specs/demo/spec.json': JSON.stringify({ version: 1, workflow: 'requirements-first', phase: 'executing', approvals: { requirements: null, design: null, tasks: null } }),
  });
  const saved = await h.bridge.call('saveProject', { body: { text: JSON.stringify({ version: 1, test: 'false', build: 'node --version' }), baseSha256: null } }); if (!saved.ok) throw new Error(saved.error.message);
  execFileSync('git', ['-C', h.workspace, 'init', '-b', 'main']);
  execFileSync('git', ['-C', h.workspace, 'add', '.']);
  execFileSync('git', ['-C', h.workspace, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit', '-m', 'fixture baseline']);
  await h.bridge.dispose();
  const failed = await h.run(['--task', 'demo:1']); expect(failed.code, failed.stdout + failed.stderr).toBe(1);
  expect(JSON.parse(failed.stdout)).toMatchObject({ outcome: 'failed', verification: 'failed' });
  expect(readFileSync(join(h.workspace, '.mermaide/specs/demo/tasks.md'), 'utf8')).toContain('- [ ] 1.');
}, 45000);
it.skipIf(process.platform === "win32")("returns a bounded error on cancellation and releases its owned Core", async () => {
  const h = await fixture([{ pieces: ['slow', 'reply'], pauseMs: 5000 }]); await h.bridge.dispose();
  const cancelled = await h.run(['--prompt', 'hello'], '1', [], 2500);
  expect(cancelled.code, cancelled.stdout + cancelled.stderr).toBe(3);
  expect(JSON.parse(cancelled.stdout)).toMatchObject({ outcome: 'error', cost: { complete: false } });
  expect(existsSync(runFilePath(h.dataDir, workspaceHash(h.workspace)))).toBe(false);
}, 45000);
it.skipIf(process.platform === "win32")("rejects background commands before dispatch instead of cancelling them after false success", async () => {
  const h = await fixture(); await h.bridge.dispose();
  for (const command of ['/goal build everything', '/review']) {
    const stopped = await h.run(['--command', command]); expect(stopped.code, stopped.stdout + stopped.stderr).toBe(2);
    expect(JSON.parse(stopped.stdout).outcome).toBe('stopped');
  }
  expect(h.bodies).toHaveLength(0);
}, 45000);
it.skipIf(process.platform === "win32")("returns a policy stop when an explicitly denied tool is followed by an ordinary final reply", async () => {
  const h = await fixture([{ pieces: [], pauseMs: 0, toolCalls: [{ id: 'deny-write', name: 'write', args: { path: 'denied.txt', content: 'forbidden' } }] }, { pieces: ['I could not write the file'], pauseMs: 0 }]);
  writeFileSync(h.policy, "version: 1\nrules:\n  - { kind: write, pattern: denied.txt, decision: deny }\n"); await h.bridge.dispose();
  const stopped = await h.run(['--prompt', 'Write denied.txt']); expect(stopped.code, stopped.stdout + stopped.stderr).toBe(2);
  expect(JSON.parse(stopped.stdout)).toMatchObject({ outcome: 'stopped', cost: { usd: 0.000168, complete: true } });
  expect(existsSync(join(h.workspace, 'denied.txt'))).toBe(false); expect(h.bodies).toHaveLength(2);
}, 45000);
it.skipIf(process.platform === "win32")("finishes only the authenticated owning invocation and retains incomplete in-flight charges", async () => {
  const h = await fixture([{ pieces: ['delayed', 'response'], pauseMs: 250 }]);
  const unavailable = await h.bridge.call('finishCiRun', { body: { id: 'ci-run-00000000-0000-0000-0000-000000000000' } });
  expect(unavailable.ok).toBe(false); expect(h.bridge.state.kind).toBe('healthy'); await h.bridge.dispose();
  const { snapshotRunConfig } = await import('../../../../core/packages/cli/src/run/config.ts');
  const { connectCore } = await import('../../../../core/packages/cli/src/connect.ts');
  const config = snapshotRunConfig(h.policy, 1), configFile = join(dirname(h.workspace), 'run.json');
  writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  const core = await connectCore({ workspace: h.workspace, dataDir: h.dataDir, exclusive: true, startIfMissing: true, launch: { executable: process.execPath, args: [main], env: h.env, serveArgs: ['--run-config', configFile] } });
  cleanups.push(() => core.close());
  const unauthorized = await fetch(`http://127.0.0.1:${core.run.port}/mermaide/v1/run/finish`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: config.id }) });
  expect(unauthorized.status).toBe(401);
  const wrong = await core.client.call('finishCiRun', { body: { id: 'ci-run-00000000-0000-0000-0000-000000000000' } }); expect(wrong.ok).toBe(false);
  const session = await core.client.call('createSession', { body: { title: 'In-flight invocation' } }); if (!session.ok) throw new Error('Session unavailable');
  const turn = await core.client.call('createTurn', { params: { id: session.value.id }, body: { prompt: 'hello' } }); if (!turn.ok) throw new Error('Turn unavailable');
  await expect.poll(() => h.bodies.length, { timeout: 5000 }).toBe(1);
  const final = await core.client.call('finishCiRun', { body: { id: config.id } }); if (!final.ok) throw new Error(final.error.message);
  expect(final.value).toMatchObject({ id: config.id, denied: false, cost: { usd: 0, complete: false } });
  const repeated = await core.client.call('finishCiRun', { body: { id: config.id } }); expect(repeated).toEqual(final);
  const late = await core.client.call('createTurn', { params: { id: session.value.id }, body: { prompt: 'must not dispatch' } }); expect(late.ok).toBe(false); expect(h.bodies).toHaveLength(1);
}, 45000);
it.skipIf(process.platform === "win32")("refuses external-agent billing before its notice or launch because its spend cannot obey the invocation cap", async () => {
  const h = await fixture();
  const script = join(h.workspace, 'ci-agent.mjs'); writeFileSync(script, 'process.exit(0);\n');
  const registered = await h.bridge.call('addExternalAgent', { body: { id: 'ci-probe', name: 'CI probe', command: process.execPath, args: [script], hosts: [] } });
  if (!registered.ok) throw new Error(registered.error.message);
  await h.bridge.dispose();
  const refused = await h.run(['--prompt', 'hello', '--model', 'external/ci-probe']);
  expect(refused.code, refused.stdout + refused.stderr).toBe(3);
  expect(JSON.parse(refused.stdout)).toMatchObject({ outcome: 'error', cost: { usd: 0, complete: true } });
  expect(h.bodies).toHaveLength(0);
}, 45000);
