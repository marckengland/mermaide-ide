import type { EngineError } from "@mermaide/engine";
import type { Result, WorktreeInventory, WorktreeSettings, WorktreePrepareRequest, WorktreeTask, WorktreeReview, WorktreeMergeRequest, WorktreeMergeResult, WorktreeRemoveRequest, WorktreeRemoveResult } from "@mermaide/protocol";

/** Workspace-bound operations. A request never supplies a repository or worktree path. */
export interface WorktreesPort {
  inventory(): Promise<WorktreeInventory>;
  configure(input: WorktreeSettings): Promise<WorktreeSettings>;
  prepare(input: WorktreePrepareRequest): Promise<WorktreeTask>;
  complete(id: string): Promise<WorktreeTask>;
  review(id: string): Promise<WorktreeReview>;
  merge(id: string, input: WorktreeMergeRequest): Promise<WorktreeMergeResult>;
  remove(id: string, input: WorktreeRemoveRequest): Promise<WorktreeRemoveResult>;
}

export async function withWorktrees<P, T>(port: P | undefined, run: (port: P) => Promise<T>): Promise<Result<T, EngineError>> {
  if (!port) return { ok: false, error: { kind: "unavailable", message: "Task worktrees are unavailable in this Core." } };
  try { return { ok: true, value: await run(port) }; }
  catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    const kind = code === "not_found" || code === "conflict" ? code : code === "invalid_input" || code === "unsafe" ? "invalid_input" : "unavailable";
    return { ok: false, error: { kind, message: error instanceof Error ? error.message : "The task worktree operation failed." } };
  }
}
