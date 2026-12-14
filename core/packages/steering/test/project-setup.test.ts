// Task 4.4: project setup's targets and what happens after review (R4.6). Real config (the config
// service with the Kiro and AGENTS.md connectors), the real policy, real checkpoints, the real
// steering engine in the prompt builder, and a scripted model: the drafts go where existing files
// are, and once the user keeps them the next turn's system prompt carries them.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { builtInConnectors, ConfigService } from "@mermaide/config";
import { policyToolPolicy, PromptBuilder, type ChangeReview } from "@mermaide/engine";
import { initShellParser, PolicyEngine } from "@mermaide/policy";
import { Snapshot } from "@mermaide/snapshot";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { call, harness, ScriptedModel, stop, text, toolCalls } from "../../engine/test/support/scripted.ts";
import { writeFileTool } from "../../engine/test/support/write-tool.ts";
import { policyReadAccess, projectSetupTargets, SteeringEngine } from "../src/index.ts";

const cleanups: string[] = [];
afterEach(() => {
  // Windows holds a folder a moment after the git that used it exits.
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
beforeAll(async () => {
  await initShellParser();
});
const noGit = { defaultBranches: () => ["main"], currentBranch: () => null };

function workspace(files: Readonly<Record<string, string>>): { readonly ws: string; readonly home: string; readonly data: string } {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "mermaide-setup-steering-")));
  cleanups.push(root);
  const ws = path.join(root, "ws");
  const home = path.join(root, "home");
  mkdirSync(ws, { recursive: true });
  mkdirSync(home, { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(ws, ...relative.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return { ws, home, data: path.join(root, "data") };
}

const configFor = (ws: string, home: string) => new ConfigService({ workspace: ws, userConfigDir: path.join(home, ".mermaide"), home, connectors: builtInConnectors() });

describe("project setup targets", () => {
  it("are all new in a workspace without steering or AGENTS.md", async () => {
    const { ws, home } = workspace({ "package.json": "{}\n" });
    const config = configFor(ws, home);
    expect(projectSetupTargets({ workspace: config.workspace, items: (await config.compile()).effective })).toEqual([
      { document: "product", path: ".mermaide/steering/product.md", exists: false, connector: null },
      { document: "tech", path: ".mermaide/steering/tech.md", exists: false, connector: null },
      { document: "structure", path: ".mermaide/steering/structure.md", exists: false, connector: null },
      { document: "agents", path: "AGENTS.md", exists: false, connector: null },
    ]);
  });

  it("point at existing files: .mermaide first, then a connector's file in place, and the root AGENTS.md", async () => {
    const { ws, home } = workspace({
      ".mermaide/steering/product.md": "---\ninclusion: always\n---\nOurs.\n",
      ".kiro/steering/product.md": "Kiro's product.\n",
      ".kiro/steering/tech.md": "Kiro's tech.\n",
      "AGENTS.md": "Run npm test.\n",
    });
    // User-level steering is never a target.
    mkdirSync(path.join(home, ".mermaide", "steering"), { recursive: true });
    writeFileSync(path.join(home, ".mermaide", "steering", "structure.md"), "User structure.\n");
    const config = configFor(ws, home);
    expect(projectSetupTargets({ workspace: config.workspace, items: (await config.compile()).effective })).toEqual([
      { document: "product", path: ".mermaide/steering/product.md", exists: true, connector: null },
      { document: "tech", path: ".kiro/steering/tech.md", exists: true, connector: "kiro" },
      { document: "structure", path: ".mermaide/steering/structure.md", exists: false, connector: null },
      { document: "agents", path: "AGENTS.md", exists: true, connector: null },
    ]);
    // With the Kiro connector off, its files aren't targets.
    writeFileSync(path.join(ws, ".mermaide", "connectors.yaml"), "version: 1\nconnectors:\n  kiro:\n    mode: off\n");
    const targets = projectSetupTargets({ workspace: config.workspace, items: (await config.compile()).effective });
    expect(targets.find((target) => target.document === "tech")).toEqual({ document: "tech", path: ".mermaide/steering/tech.md", exists: false, connector: null });
  });
});

describe("after review", () => {
  it("steering picks up the drafts the user kept, and not the ones they rejected", async () => {
    const { ws, home, data } = workspace({ ".kiro/steering/tech.md": "# Tech\n\n- Node 24\n", "AGENTS.md": "# Agents\n\n- Run npm test.\n" });
    const config = configFor(ws, home);
    const targets = projectSetupTargets({ workspace: config.workspace, items: (await config.compile()).effective });
    const policy = await PolicyEngine.create({ workspace: ws, userConfigDir: path.join(home, ".mermaide"), home, git: noGit });
    const steering = new SteeringEngine({ workspace: ws, home, items: () => config.last?.effective ?? [], readAccess: policyReadAccess({ policy }) });
    const drafts = [
      call("w1", "write", { path: ".mermaide/steering/product.md", content: "---\ninclusion: always\n---\n# Product\n\nPRODUCT-DRAFT: a todo app.\n" }),
      call("w2", "write", { path: ".kiro/steering/tech.md", content: "# Tech\n\n- Node 24\n- TECH-DRAFT: TypeScript strict\n" }),
      call("w3", "write", { path: ".mermaide/steering/structure.md", content: "---\ninclusion: always\n---\n# Structure\n\nSTRUCTURE-DRAFT: src/ holds the app.\n" }),
      call("w4", "write", { path: "AGENTS.md", content: "# Agents\n\n- Run npm test.\n- AGENTS-DRAFT: read the steering.\n" }),
    ];
    const model = new ScriptedModel([[...drafts, toolCalls], [text("Drafts ready."), stop], [text("Hi."), stop]]);
    const h = harness({
      model,
      tools: [writeFileTool(ws)],
      policy: policyToolPolicy(policy),
      prompt: new PromptBuilder({ contributors: [steering] }),
      checkpoints: { snapshot: new Snapshot({ worktree: ws, gitdir: path.join(data, "snapshot") }) },
    });
    const changes: ChangeReview | undefined = h.engine.changes;
    if (!changes) throw new Error("no change review");
    const started = h.engine.startProjectSetup({ root: config.workspace, targets });
    if (!started.ok) throw new Error(started.error.message);
    await h.engine.turns.whenIdle();
    const { id: sessionId } = started.value.session;
    const turnId = started.value.turn.id;
    const diff = await changes.turnChanges(sessionId, turnId);
    if (!diff.ok) throw new Error(diff.error.message);
    expect(diff.value.state).toBe("awaiting_review");
    // Keep everything but structure.md.
    for (const file of diff.value.files) {
      for (const hunk of file.hunks) {
        const decided = file.path === ".mermaide/steering/structure.md" ? await changes.rejectHunk(sessionId, turnId, hunk.id) : await changes.acceptHunk(sessionId, turnId, hunk.id);
        if (!decided.ok) throw new Error(decided.error.message);
      }
    }
    await h.engine.turns.whenIdle();
    expect(readFileSync(path.join(ws, "AGENTS.md"), "utf8")).toContain("AGENTS-DRAFT");

    // What the Core does on the setup session's review events: compile again.
    await config.compile();
    const next = h.engine.turns.submit(h.sessionId, { prompt: "Hello" });
    if (!next.ok) throw new Error(next.error.message);
    await h.engine.turns.whenIdle();
    const system = `${model.requests.at(-1)?.system ?? ""}\n${model.requests.at(-1)?.systemTurn ?? ""}`;
    expect(system).toContain("PRODUCT-DRAFT");
    expect(system).toContain("TECH-DRAFT");
    expect(system).toContain("AGENTS-DRAFT");
    expect(system).not.toContain("STRUCTURE-DRAFT");
    // Two turns, a review, and snapshots: over 5 s on the Windows runner.
  }, 30_000);
});
