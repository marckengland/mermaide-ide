import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { BoardSnapshot, ProjectState, SkillInventory, SkillUpdatePlan, WorktreeInventory, AttentionList } from "@mermaide/protocol";
import { CoreBridge } from "../../src/bridge/bridge.ts";
import { approvePendingConfig, startCore, until, type Cleanup } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

it.skipIf(process.platform === "win32")("dispatches two real independent worktree Cores only after their own reviews and verified source identity", async () => {
  const requirements = "# Requirements\n### Requirement 1: Task board fixture\n1. THE Fixture SHALL keep independent task execution.\n";
  const design = "# Design\n## Independent tasks (R1.1)\nEach task runs the confirmed local checks.\n";
  const tasks = "# Tasks\n- [ ] 1.1 First independent task\n  - _Requirements: 1.1_\n- [ ] 1.2 Second independent task\n  - _Requirements: 1.1_\n";
  const at = new Date().toISOString(), approval = (text: string) => ({ at, sha256: createHash("sha256").update(text).digest("hex") });
  const state = JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: { requirements: approval(requirements), design: approval(design), tasks: approval(tasks) } });
  const spec = ".mermaide/specs/board-demo", projectText = JSON.stringify({ version: 1, build: "node --version", test: "node --version" });
  const parent = await startCore(cleanups, { replies: [{ pieces: ["Independent task completed."] }], files: { [`${spec}/requirements.md`]: requirements, [`${spec}/design.md`]: design, [`${spec}/tasks.md`]: tasks, [`${spec}/spec.json`]: state, ".mermaide/project.json": projectText } });
  const workspace = realpathSync(parent.workspace), directory = dirname(workspace), dataDir = join(directory, "data");
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Board fixture", GIT_AUTHOR_EMAIL: "fixture@mermaide.local", GIT_COMMITTER_NAME: "Board fixture", GIT_COMMITTER_EMAIL: "fixture@mermaide.local" } });
  git("init", "-b", "main"); git("add", "--", spec, ".mermaide/project.json"); git("commit", "-m", "Isolated board source inputs");
  await approvePendingConfig(parent);
  const initial = await parent.bridge.call("getBoard", {}); expect(initial.ok).toBe(true); if (!initial.ok) throw new Error(initial.error.message);
  expect(BoardSnapshot.parse(initial.value).candidates).toContainEqual(expect.objectContaining({ spec: "board-demo", root: ".mermaide/specs" }));
  const queued = await parent.bridge.call("queueBoardTasks", { body: { spec: "board-demo", root: ".mermaide/specs", tasks: ["1.1", "1.2"], independent: true } });
  expect(queued.ok).toBe(true); if (!queued.ok) throw new Error(queued.error.message);
  let inventory: WorktreeInventory | undefined;
  await expect.poll(async () => { const result = await parent.bridge.call("listWorktrees", {}); if (!result.ok) throw new Error(result.error.message); inventory = WorktreeInventory.parse(result.value); return inventory.tasks.filter(task => task.status === "ready").length; }, { timeout: 20_000 }).toBe(2);
  expect(new Set(inventory!.tasks.map(task => task.root)).size).toBe(2);
  expect(new Set(inventory!.tasks.map(task => task.portBase)).size).toBe(2);
  expect(parent.bodies).toHaveLength(0);
  const entry = fileURLToPath(new URL("../../../../core/packages/cli/src/main.ts", import.meta.url));
  const children: CoreBridge[] = [];
  const logs: string[] = [];
  for (const task of inventory!.tasks) {
    const bridge = new CoreBridge({ onLog: line => logs.push(line), launch: { node: process.execPath, entry: [entry], workspace: task.root!, dataDir, env: { HOME: join(directory, "home"), USERPROFILE: join(directory, "home"), MERMAIDE_MODELS_FILE: join(directory, "models.yaml"), MERMAIDE_CONFIG_DIR: join(directory, "config"), FAKE_API_KEY: "sk-fake", MERMAIDE_DEFAULT_MODEL: "", MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" } } });
    children.push(bridge); cleanups.push(() => bridge.dispose()); bridge.start();
    await until(() => bridge.state.kind === "healthy", "worktree Core to start");
    const skills = await bridge.call("listSkills", {}), project = await bridge.call("getProject", {});
    expect(skills.ok && SkillInventory.parse(skills.value).workspaceTrusted).toBe(false);
    expect(project.ok && ProjectState.parse(project.value).status).toBe("unconfirmed");
  }
  expect(new Set(children.map(child => child.pid)).size).toBe(2);
  expect(parent.bodies).toHaveLength(0);
  for (const bridge of children) {
    const prepared = await bridge.call("prepareSkillUpdate", { body: { operation: "review", reviewId: "workspace-trust" } });
    if (!prepared.ok) throw new Error(prepared.error.message);
    const plan = SkillUpdatePlan.parse(prepared.value); expect(plan.canApply).toBe(true); expect(plan.findings.filter(finding => finding.severity === "block")).toEqual([]);
    const applied = await bridge.call("applySkillUpdate", { params: { id: plan.id }, body: { approvalHash: plan.approvalHash, reviewed: true, resolveConflicts: false, overrideBlocks: false } });
    expect(applied.ok).toBe(true); await approvePendingConfig({ bridge });
  }
  expect(parent.bodies).toHaveLength(0);
  for (const bridge of children) {
    const result = await bridge.call("getProject", {}); if (!result.ok) throw new Error(result.error.message);
    const project = ProjectState.parse(result.value);
    expect((await bridge.call("saveProject", { body: { text: project.current!.text, baseSha256: project.current!.sha256 } })).ok).toBe(true);
  }
  let board: BoardSnapshot | undefined;
  await expect.poll(async () => { const result = await parent.bridge.call("getBoard", {}); if (!result.ok) throw new Error(result.error.message); board = BoardSnapshot.parse(result.value); return board.cards.filter(card => card.column === "waiting" && card.activity.kind === "permission").length; }, { timeout: 20_000 }).toBe(2);
  await expect.poll(async () => {
    for (const child of children) {
      const pending = await child.call("listAttention", { query: { status: "pending" } }); if (!pending.ok) throw new Error(pending.error.message);
      for (const attention of AttentionList.parse(pending.value).attention) if (attention.kind === "permission") {
        expect(attention.detail.args).toMatchObject({ command: "node --version" });
        expect((await child.call("answerAttention", { params: { id: attention.id }, body: { optionId: "allow" } })).ok).toBe(true);
      }
    }
    const result = await parent.bridge.call("getBoard", {}); if (!result.ok) throw new Error(result.error.message);
    board = BoardSnapshot.parse(result.value); return board.cards.filter(card => card.column === "review").length;
  }, { timeout: 30_000 }).toBe(2);
  expect(parent.bodies.length).toBeGreaterThanOrEqual(2);
  expect(board!.cards.every(card => card.canMerge && !card.canStop && card.model === "fake/model-1")).toBe(true);
  expect(board!.cards.every(card => card.cost.usd !== null && card.cost.complete)).toBe(true);
  expect(board!.cards.some(card => card.column === "done")).toBe(false);
}, 60_000);
