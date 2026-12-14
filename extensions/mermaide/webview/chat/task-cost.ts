import { SpecRunState, TASK_EVENT, TaskEvent, TaskReceiptList, UsageReport } from "@mermaide/protocol";
import { useEffect, useState } from "react";
import type { CostScope } from "../shared/cost.ts";
import type { HostChannel } from "../shared/host.ts";

export interface SessionTaskCost {
  readonly scope: Extract<CostScope, { kind: "task" }>;
  readonly title: string;
  readonly complete: boolean;
}

/** Read identity from attributed calls, then a saved receipt; never infer a task from its title. */
export async function loadSessionTaskCost(host: Pick<HostChannel, "call">, session: string): Promise<SessionTaskCost | undefined> {
  const [tasks, specs] = await Promise.all([
    host.call("getUsage", { query: { group: "task", scope: "workspace", session } }, UsageReport),
    host.call("getUsage", { query: { group: "spec", scope: "workspace", session } }, UsageReport),
  ]);
  if (!tasks.ok || !specs.ok || tasks.value.truncated || specs.value.truncated || tasks.value.rows.length !== 1 || specs.value.rows.length !== 1) return undefined;
  const task = tasks.value.rows[0]!;
  const spec = specs.value.rows[0]!;
  const qualified = /^(\.(?:mermaide|kiro)\/specs)\/([^/]+)$/.exec(spec.key);
  if (!qualified || !task.key.startsWith(`${spec.key}#`)) return undefined;
  const root = qualified[1]!;
  const id = qualified[2]!;
  const taskId = task.key.slice(spec.key.length + 1);
  const [receipts, run] = await Promise.all([
    host.call("listTaskReceipts", { params: { id }, query: { root, task: taskId } }, TaskReceiptList),
    host.call("getSpecRun", { params: { id }, query: { root } }, SpecRunState),
  ]);
  const receipt = receipts.ok ? receipts.value.receipts.filter((row) => row.sessionId === session).at(-1) : undefined;
  return { scope: { kind: "task", id: task.key, spec: spec.key, session }, title: `${id} / ${taskId}`, complete: receipt !== undefined && task.lastAt <= receipt.at && run.ok && run.value.current?.sessionId !== session };
}

/** Restore task cost after reopening a chat, and update it as calls and task receipts arrive. */
export function useSessionTaskCost(host: HostChannel, session: string | null, healthy: boolean, reloads: number): SessionTaskCost | undefined {
  const [task, setTask] = useState<SessionTaskCost>();
  useEffect(() => {
    setTask(undefined);
    if (!session || !healthy) return;
    let live = true;
    let generation = 0;
    const load = async () => {
      const mine = ++generation;
      const next = await loadSessionTaskCost(host, session);
      if (live && mine === generation) setTask((previous) => next ?? previous);
    };
    void load();
    const stop = host.subscribe(["model.usage", TASK_EVENT], (event) => {
      if (event.type === TASK_EVENT) {
        const parsed = TaskEvent.safeParse(event.data);
        if (parsed.success && "sessionId" in parsed.data && parsed.data.sessionId === session) {
          const data = parsed.data;
          setTask({ scope: { kind: "task", id: `${data.root}/${data.id}#${data.task}`, spec: `${data.root}/${data.id}`, session }, title: `${data.id} / ${data.task}`, complete: data.reason === "finished" });
          // A retry still has its earlier receipt until this run finishes.
          if (data.reason === "started" || data.reason === "attempt") { generation++; return; }
        }
      }
      void load();
    });
    return () => { live = false; stop(); };
  }, [host, session, healthy, reloads]);
  return task?.scope.session === session ? task : undefined;
}
