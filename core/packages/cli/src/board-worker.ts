import { SessionId, TurnId, ToolCallStatus, type EventEnvelope, type WorktreeTask } from "@mermaide/protocol";
import { realpath } from "node:fs/promises";
import type { BoardJob, BoardObservation, BoardWorker } from "./board.ts";
import { connectCore } from "./connect.ts";
import { terminalEvents } from "./terminal-events.ts";

export async function connectBoardWorker(input: { task: WorktreeTask; dataDir: string; signal: AbortSignal; progress: (event: { turn: string; tool?: { id: string; name: string; status: ToolCallStatus } }) => void }): Promise<BoardWorker> {
  if (!input.task.root) throw new Error("Worktree is not ready.");
  if (await realpath(input.task.root) !== input.task.root) throw new Error("Worktree ownership path changed.");
  const closing = new AbortController(), signal = AbortSignal.any([input.signal, closing.signal]);
  const core = await connectCore({ workspace: input.task.root, dataDir: input.dataDir, startIfMissing: false, signal });
  let current: BoardJob | undefined, currentTurn: string | null = null, currentSession: string | null = null, streamConnected = false;
  const tools = new Map<string, { id: string; name: string; status: ToolCallStatus }>();
  function event(event: EventEnvelope): void {
    if (!current || !currentTurn || !currentSession || Date.parse(event.at) < Date.parse(current.startedAt ?? current.createdAt)) return;
    const data = event.data as Record<string, unknown>;
    if (data.turnId !== currentTurn || data.sessionId !== currentSession) return;
    if (event.type === "turn.tool_call" && typeof data.toolCallId === "string" && typeof data.name === "string") {
      const status = ToolCallStatus.safeParse(data.status); if (!status.success) return;
      const tool = { id: data.toolCallId, name: data.name, status: status.data };
      if (tool.status !== "running") tools.delete(tool.id);
      else if (tools.size < 100 || tools.has(tool.id)) tools.set(tool.id, tool);
      input.progress({ turn: currentTurn, tool });
    } else if (event.type === "turn.delta" || event.type === "turn.reasoning" || event.type === "turn.state") input.progress({ turn: currentTurn });
  }
  // Disconnects invalidate observation; the coordinator attaches afresh without resending starts.
  void terminalEvents({ core, signal, onConnected: () => { streamConnected = true; }, onEvent: event, onReset: () => { streamConnected = false; closing.abort(); }, onId: () => {} }).catch(() => {}).finally(() => { streamConnected = false; });
  async function inspect(job: BoardJob): Promise<BoardObservation> {
    current = job;
    const target = { id: job.spec }, query = { root: job.root };
    const [run, receipts, skills, project] = await Promise.all([
      core.client.call("getSpecRun", { params: target, query: { ...query, activity: "tools" } }), core.client.call("listTaskReceipts", { params: target, query: { ...query, task: job.task } }), core.client.call("listSkills", {}), core.client.call("getProject", {}),
    ]);
    if (!run.ok || !receipts.ok || !skills.ok || !project.ok) throw new Error("Worker state is unavailable.");
    const receipt = receipts.value.receipts.findLast(receipt => receipt.operationKey === job.executionKey);
    const active = run.value.mode !== null ? run.value : null;
    if (active?.current?.task && active.current.task !== job.task && active.operationKey === job.executionKey) throw new Error("Worker execution ownership changed.");
    currentSession = active?.operationKey === job.executionKey ? active.current?.sessionId ?? null : receipt?.sessionId ?? null;
    currentTurn = active?.operationKey === job.executionKey ? active.current?.turnId ?? null : null;
    let updated = "", model = job.model, waiting: NonNullable<BoardObservation["active"]>["waiting"] = active?.current?.turnId ? null : "verification";
    if (currentTurn) {
      const turn = await core.client.call("getTurn", { params: { id: TurnId.parse(currentTurn) } });
      if (!turn.ok || turn.value.sessionId !== currentSession) throw new Error("Worker turn ownership changed.");
      updated = turn.value.updatedAt;
      model = turn.value.routing?.at(-1)?.model ?? turn.value.model ?? model;
      if (turn.value.endedAt) waiting = "verification";
      if (turn.value.state === "awaiting_user" || turn.value.state === "awaiting_review") waiting = "permission";
      tools.clear();
      if (run.value.activity?.turnId !== currentTurn) throw new Error("Worker tool metadata is unavailable or changed ownership.");
      for (const tool of run.value.activity.tools) if (tool.status === "running") tools.set(tool.id, tool);
    }
    if (active && currentSession) {
      const attention = await core.client.call("listAttention", { query: { status: "pending", session: SessionId.parse(currentSession) } });
      if (!attention.ok) throw new Error("Worker attention is unavailable.");
      if (attention.value.attention.length) waiting = attention.value.attention.some(card => card.kind === "budget") ? "budget" : attention.value.attention.some(card => card.kind === "question") ? "question" : "permission";
    }
    let cost: BoardObservation["cost"] = { usd: null, complete: false };
    if (currentSession) {
      const usage = await core.client.call("getUsage", { query: { group: "session", session: SessionId.parse(currentSession), scope: "workspace" } });
      if (usage.ok && usage.value.rows.length) cost = { usd: usage.value.rows.reduce((sum, row) => sum + row.costUsd.total, 0), complete: !usage.value.truncated && usage.value.rows.every(row => row.incompleteCalls === 0 && row.unpricedCalls === 0) };
    }
    const trusted = skills.value.workspaceTrusted && skills.value.reviews.every(review => review.status === "approved") && project.value.status === "confirmed" && project.value.commands !== null;
    if (!streamConnected && !receipt) throw new Error("Worker event stream disconnected.");
    return { ready: trusted && streamConnected, reason: trusted ? null : "Review this worktree's configuration and confirm its project commands.", active: active ? { operationKey: active.operationKey ?? null, turn: currentTurn, updated, waiting, tools: [...tools.values()], model } : null, receipt: receipt ? { operationKey: receipt.operationKey!, passed: receipt.outcome === "passed" && receipt.verification === "passed", model: receipt.model, durationMs: receipt.durationMs } : null, cost };
  }
  return {
    inspect,
    start: async job => {
      const observation = await inspect(job);
      if (!observation.ready || observation.active) throw new Error("Worker requires review or is already running.");
      const identity = await core.client.call("getBoardInput", { params: { id: job.spec }, query: { root: job.root, task: job.task } });
      if (!identity.ok || identity.value.inputHash !== job.inputHash) throw new Error("Worktree approved inputs differ from the queued source.");
      const started = await core.client.call("runSpecTask", { params: { id: job.spec, task: job.task }, query: { root: job.root }, body: { operationKey: job.executionKey, inputHash: job.inputHash, ...(job.model ? { model: job.model } : {}) } });
      if (!started.ok || started.value.operationKey !== job.executionKey) throw new Error("Worker start was refused or its result is uncertain.");
    },
    stop: async operationKey => {
      if (!current || current.executionKey !== operationKey) throw new Error("Worker execution identity changed.");
      const stopped = await core.client.call("stopSpecTasks", { params: { id: current.spec }, query: { root: current.root, operationKey } });
      if (!stopped.ok) throw new Error("Worker execution is no longer active.");
    },
    close: async () => { closing.abort(); await core.close(); },
  };
}
