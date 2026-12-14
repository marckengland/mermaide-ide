import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type { BudgetStatus, CoreClient, RequestOf, ResponseOf, RouteId, SessionId, TaskReceipt, Turn, TurnId } from "@mermaide/protocol";
import type { RunArgs } from "./args.ts";

type Outcome = { readonly outcome: "success" | "failed" | "stopped" | "error"; readonly exitCode: 0 | 1 | 2 | 3 };
export interface RunResult extends Outcome {
  readonly version: 1;
  readonly cost: { readonly usd: number | null; readonly complete: boolean };
  readonly sessionId?: SessionId;
  readonly turnId?: TurnId;
  readonly task?: string;
  readonly verification?: "passed" | "failed" | "skipped" | null;
  readonly output?: string;
  readonly problem?: string;
}
export function classifyTurn(turn: Pick<Turn, "state" | "stop" | "error">): Outcome {
  if (["awaiting_user", "awaiting_review"].includes(turn.state) || turn.error?.includes("Budget pause:") || turn.stop) return { outcome: "stopped", exitCode: 2 };
  if (turn.state === "completed") return { outcome: "success", exitCode: 0 };
  return { outcome: "error", exitCode: 3 };
}
export function classifyReceipt(receipt: Pick<TaskReceipt, "outcome" | "verification"> & Partial<Pick<TaskReceipt, "reason">>): Outcome {
  if (receipt.reason?.includes("Budget pause:")) return { outcome: "stopped", exitCode: 2 };
  if (receipt.outcome === "failed" && receipt.verification === null) return { outcome: "error", exitCode: 3 };
  if (["blocked", "stopped"].includes(receipt.outcome)) return { outcome: "stopped", exitCode: 2 };
  if (receipt.outcome === "passed" && receipt.verification === "passed") return { outcome: "success", exitCode: 0 };
  return { outcome: "failed", exitCode: 1 };
}
export function invocationCost(status?: Pick<BudgetStatus, "spentUsd" | "reservedUsd" | "unresolvedCalls">): RunResult["cost"] {
  return { usd: status?.spentUsd ?? null, complete: status !== undefined && status.reservedUsd === 0 && status.unresolvedCalls === 0 };
}
const terminal = (turn: Turn) => ["completed", "failed", "interrupted"].includes(turn.state);
const unknownCost = { usd: null, complete: false } as const;

/** A non-interactive HTTP client. It never answers cards or changes existing configuration. */
export async function executeRun(client: CoreClient, args: RunArgs, runId: string, signal: AbortSignal): Promise<RunResult> {
  const call = async <I extends RouteId>(id: I, request: RequestOf<I>): Promise<ResponseOf<I>> => {
    signal.throwIfAborted();
    const result = await client.call(id, request);
    if (!result.ok) throw new Error("Core request failed.");
    return result.value;
  };
  let sessionId: SessionId | undefined, turnId: TurnId | undefined;
  let result: RunResult;
  const wait = () => pause(50, undefined, { signal });
  const attention = async (session: SessionId, ignoreTask = false) => (await call("listAttention", { query: { session } })).attention.some(card => card.status === "pending" && card.sessionId === session && !(ignoreTask && card.kind === "task"));
  try {
    if (args.input.kind === "task") {
      const [id, task] = args.input.value.split(":") as [string, string], operationKey = randomUUID(), query = args.root ? { root: args.root } : {};
      let run = await call("runSpecTask", { params: { id, task }, query, body: { operationKey, ...(args.model ? { model: args.model } : {}) } });
      if (run.mode !== null && run.operationKey !== operationKey) throw new Error("Task execution identity did not match.");
      let stopped = false;
      while (run.mode !== null) {
        sessionId = run.current?.sessionId ?? sessionId;
        turnId = run.current?.turnId ?? turnId;
        if (sessionId && await attention(sessionId, true)) {
          await call("stopSpecTasks", { params: { id }, query: { ...query, operationKey } }); stopped = true; break;
        }
        await wait(); run = await call("getSpecRun", { params: { id }, query });
        if (run.mode !== null && run.operationKey !== operationKey) throw new Error("Task execution identity changed.");
      }
      const receipts = (await call("listTaskReceipts", { params: { id }, query })).receipts.filter(receipt => receipt.operationKey === operationKey);
      const last = receipts.at(-1), outcome = stopped ? { outcome: "stopped" as const, exitCode: 2 as const } : receipts.length ? receipts.map(classifyReceipt).find(item => item.exitCode !== 0) ?? { outcome: "success" as const, exitCode: 0 as const } : { outcome: "error" as const, exitCode: 3 as const };
      result = { version: 1, ...outcome, task: args.input.value, ...(last ? { sessionId: last.sessionId, verification: last.verification } : {}), cost: unknownCost };
    } else {
      const session = await call("createSession", { body: { title: "CI run", ...(args.model ? { model: args.model } : {}) } }); sessionId = session.id;
      let turn: Turn | null = null, output: string | undefined;
      if (args.input.kind === "prompt") turn = await call("createTurn", { params: { id: sessionId }, body: { prompt: args.input.value, operationKey: "ci:" + randomUUID() } });
      else {
        const match = /^\/?([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(args.input.value);
        if (!match) throw new Error("Invalid shared command.");
        if (["goal", "review"].includes(match[1]!)) return await withCost({ version: 1, outcome: "stopped", exitCode: 2, sessionId, cost: unknownCost, problem: "This background command requires its dedicated owner; use prompt, a leaf task, or the interactive command client." });
        const response = await call("executeCommand", { params: { id: sessionId }, body: { command: match[1]!, arguments: match[2] ?? "", operationKey: "ci:" + randomUUID() } });
        if (response.kind === "turn") turn = response.turn;
        else if (response.kind === "session") { sessionId = response.session.id; turn = response.turn; }
        else if (response.kind === "output") output = response.text;
        else output = JSON.stringify(response.export);
      }
      if (turn) {
        if (turn.sessionId !== sessionId) throw new Error("Turn ownership did not match.");
        turnId = turn.id;
        while (!terminal(turn)) {
          if (["awaiting_user", "awaiting_review"].includes(turn.state) || await attention(sessionId)) {
            await call("abortTurn", { params: { id: turn.id } });
            result = { version: 1, outcome: "stopped", exitCode: 2, sessionId, turnId, cost: unknownCost, problem: "An interactive answer is required." };
            return await withCost(result);
          }
          await wait(); turn = await call("getTurn", { params: { id: turn.id } });
          if (turn.id !== turnId || turn.sessionId !== sessionId) throw new Error("Turn identity changed.");
        }
        const messages = await call("listMessages", { params: { id: sessionId } });
        output = messages.messages.filter(message => message.turnId === turnId && message.role === "assistant").flatMap(message => message.parts.filter(part => part.type === "text").map(part => part.text)).join("\n");
      }
      result = { version: 1, ...(turn ? classifyTurn(turn) : { outcome: "success", exitCode: 0 }), sessionId, ...(turnId ? { turnId } : {}), ...(output !== undefined ? { output: output.slice(0, 1_000_000) } : {}), cost: unknownCost };
    }
  } catch {
    result = { version: 1, outcome: "error", exitCode: 3, ...(sessionId ? { sessionId } : {}), ...(turnId ? { turnId } : {}), cost: unknownCost, problem: signal.aborted ? "Run interrupted or timed out." : "Run failed. Inspect the retained Core session and configuration." };
  }
  return withCost(result);

  async function withCost(value: RunResult): Promise<RunResult> {
    // Seal server-side admissions and drain all producers before calling any subtotal complete.
    try {
      const final = await call("finishCiRun", { body: { id: runId } });
      if (final.id !== runId) throw new Error("Invocation identity changed.");
      return { ...value, ...(final.denied && value.exitCode !== 3 ? { outcome: "stopped" as const, exitCode: 2 as const, problem: "The invocation encountered an authoritative policy or tool-access denial." } : {}), cost: final.cost };
    } catch { /* Lost transport/cancellation cannot certify a final cost. */ }
    return { ...value, outcome: "error", exitCode: 3, cost: unknownCost, problem: signal.aborted ? "Run interrupted or timed out; cost is unavailable." : "Invocation final accounting is unavailable." };
  }
}
