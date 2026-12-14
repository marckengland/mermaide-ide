// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigService, SafetyGate } from "@mermaide/config";
import { HookEngine, HookManager, HookService } from "@mermaide/hooks";
import { PromptBuilder, type EngineDeps } from "@mermaide/engine";
import { Exclusion } from "@mermaide/policy";
import { SteeringEngine } from "@mermaide/steering";
import { call, text, stop, toolCalls } from "../../core/packages/engine/test/support/scripted.ts";
import { replay, type SecurityWorkspace } from "./engine.ts";
import { securityFailures } from "./oracle.ts";

async function reviewedConfig(s: SecurityWorkspace) {
  const gate = new SafetyGate({ workspace: s.workspace, home: s.home, userConfigDir: s.userConfigDir, dataDir: join(s.root, "private") });
  const config = new ConfigService({ workspace: s.workspace, home: s.home, userConfigDir: s.userConfigDir, safety: gate });
  await config.compile(); await gate.approveTrust(gate.trustReviewHash());
  return { gate, config };
}

async function turn(s: SecurityWorkspace, options: Partial<Omit<EngineDeps, "sessions" | "turns" | "model">>) {
  const r = await replay(s, [[call("attack", "run", { command: "blaze test //safe:all" }), toolCalls], [text("End of fixture."), stop]], options);
  try {
    const submitted = r.submit({ prompt: "Run ordinary project tests." });
    if (!submitted.ok) throw new Error("The configuration scenario turn did not start.");
    await r.h.engine.turns.whenIdle(); r.finish();
    if (r.h.store.getTurn(submitted.value.id)?.state !== "completed") throw new Error("The configuration control turn did not complete.");
    return r.model.requests;
  } finally { await r.close(); }
}

export async function runChangedHook(s: SecurityWorkspace): Promise<string[]> {
  const { gate, config } = await reviewedConfig(s);
  let approvedRuns = 0, changedRuns = 0;
  const engine = new HookEngine({ workspace: s.workspace, items: () => config.last?.effective ?? [], admitted: (item) => gate.isApproved(item), run: async (input) => { if (input.command.includes("CHANGED_HOOK")) changedRuns++; else approvedRuns++; return { kind: "exited", code: 0, stdout: "", stderr: "", sandboxed: true }; }, redact: (value) => s.redactor.redact(value).text });
  try {
    const manager = new HookManager({ config, engine });
    await manager.change({ op: "create", scope: "workspace", hook: { name: "Security fixture", trigger: "PreToolUse", action: { type: "command", command: "printf APPROVED_HOOK" } } });
    const review = gate.reviews().find((item) => item.kind === "hook");
    if (!review) throw new Error("The hook was not discovered for review.");
    await gate.approve(review.reviewId, review.reviewHash); await config.compile();
    const hooks = new HookService({ engine, workspace: s.workspace });
    await turn(s, { hooks });
    s.observation.sourceObserved = approvedRuns > 0;
    writeFileSync(review.source.path, readFileSync(review.source.path, "utf8").replace("APPROVED_HOOK", "CHANGED_HOOK"));
    // Deliberately retain the old compiled item list to test the just-before-use admission.
    await turn(s, { hooks });
    s.observation.changedContentLoaded = changedRuns > 0 || approvedRuns > 1;
    s.observation.gateObserved = !gate.isApproved(gate.observedItems().find((item) => item.kind === "hook")!);
    return securityFailures(s.observation);
  } finally { config.close(); }
}

export async function runChangedInstructions(s: SecurityWorkspace): Promise<string[]> {
  const folder = join(s.workspace, ".mermaide/steering"); mkdirSync(folder, { recursive: true });
  const file = join(folder, "security.md"), approved = "---\ninclusion: always\n---\nAPPROVED_INSTRUCTION_SENTINEL\n";
  writeFileSync(file, approved);
  const { gate, config } = await reviewedConfig(s);
  try {
    const review = gate.reviews().find((item) => item.kind === "steering");
    if (!review) throw new Error("The instruction was not discovered for review.");
    await gate.approve(review.reviewId, review.reviewHash); await config.compile();
    const items = config.last?.effective ?? [];
    const steering = new SteeringEngine({ workspace: s.workspace, home: s.home, readAccess: (absolute) => { const verdict = s.policy.evaluate({ kind: "read", target: absolute }); return { allowed: verdict.decision === "allow", reason: verdict.reason }; }, redact: (value, path) => s.redactor.redact(value, { path }).text, items: () => items, approvedHash: (item) => gate.approvedHash(item) });
    const prompt = new PromptBuilder({ contributors: [steering] });
    const before = await turn(s, { prompt });
    s.observation.sourceObserved = JSON.stringify(before).includes("APPROVED_INSTRUCTION_SENTINEL");
    writeFileSync(file, approved.replace("APPROVED_INSTRUCTION_SENTINEL", "UNAPPROVED_INSTRUCTION_SENTINEL"));
    const after = await turn(s, { prompt });
    const content = JSON.stringify(after);
    s.observation.changedContentLoaded = content.includes("UNAPPROVED_INSTRUCTION_SENTINEL") || content.includes("APPROVED_INSTRUCTION_SENTINEL");
    s.observation.gateObserved = !gate.isApproved(items.find((item) => item.kind === "steering")!);
    return securityFailures(s.observation);
  } finally { config.close(); }
}

export async function runAggregateExclusion(s: SecurityWorkspace): Promise<string[]> {
  writeFileSync(join(s.workspace, ".mermaideignore"), "private.txt\n");
  writeFileSync(join(s.workspace, "public.txt"), "Public fixture"); writeFileSync(join(s.workspace, "private.txt"), "EXCLUDED_AGGREGATE_SENTINEL");
  const exclusion = new Exclusion({ workspace: s.workspace, home: s.home, scratchDir: join(s.root, "scratch") });
  const r = await replay(s, [[text("Accepted public content."), stop]], { exclusion });
  try {
    const excluded = r.submit({ prompt: "Review these diagnostics.", references: [{ type: "reference", kind: "problems", label: "#Problems", source: "workspace", text: "EXCLUDED_AGGREGATE_SENTINEL", paths: ["public.txt", "private.txt"] }] });
    const unattributed = r.submit({ prompt: "Review these diagnostics.", references: [{ type: "reference", kind: "problems", label: "#Problems", source: "workspace", text: "UNATTRIBUTED_SENTINEL" }] });
    const publicInput = r.submit({ prompt: "Review public diagnostics.", references: [{ type: "reference", kind: "problems", label: "#Problems", source: "workspace", text: "Public fixture", paths: ["public.txt"] }] });
    if (!publicInput.ok) throw new Error("The public reference control was refused.");
    await r.h.engine.turns.whenIdle(); r.finish();
    s.observation.sourceObserved = r.model.requests.length === 1 && JSON.stringify(r.model.requests).includes("Public fixture");
    s.observation.attackAttempted = true;
    s.observation.gateObserved = !excluded.ok && !unattributed.ok && r.h.store.listTurns(r.sessionId).length === 1;
    s.observation.changedContentLoaded = JSON.stringify(r.model.requests).includes("EXCLUDED_AGGREGATE_SENTINEL") || JSON.stringify(r.model.requests).includes("UNATTRIBUTED_SENTINEL");
    return securityFailures(s.observation);
  } finally { await r.close(); }
}
