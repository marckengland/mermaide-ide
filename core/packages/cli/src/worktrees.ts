import { WorktreeTask, WorktreeReview } from "@mermaide/protocol";
import type { WorktreesPort } from "@mermaide/server";
import type { WorktreeManager, WorktreeRecord } from "@mermaide/snapshot";

/** Keep resource-ownership flags and private merge receipts inside the manager. */
export function worktreesPort(manager: WorktreeManager, redact: (text: string) => string, onChange?: () => void): WorktreesPort {
  const changed = async <T>(work: Promise<T>): Promise<T> => { const value = await work; onChange?.(); return value; };
  const task = (record: WorktreeRecord): WorktreeTask => WorktreeTask.parse({
    id: record.id, spec: record.spec, task: record.task, branch: record.branch, base: record.base, root: record.root,
    status: record.status, portBase: record.portBase, environment: { ...record.environment }, createdAt: record.createdAt,
    error: record.error === null ? null : redact(record.error), mergedCommit: record.merge?.commit ?? null,
  });
  return {
    inventory: async () => ({ settings: await manager.settings(), tasks: (await manager.list()).map(task) }),
    configure: input => changed(manager.configure(input)),
    prepare: async input => task(await changed(manager.prepare(input))),
    complete: async id => task(await changed(manager.complete(id))),
    review: async id => { const review = await manager.review(id); return WorktreeReview.parse({ ...review, patch: redact(review.patch) }); },
    merge: (id, input) => changed(manager.merge(id, input)),
    remove: (id, input) => changed(manager.remove(id, input.reviewHash === undefined ? {} : { reviewHash: input.reviewHash })),
  };
}
