export type WorktreeStatus = "queued" | "creating" | "ready" | "in_review" | "merging" | "merged" | "failed";
export interface WorktreeSettings { readonly concurrency: number; readonly basePort: number }
export interface WorktreeMergeReceipt {
  readonly sourceCommit: string;
  readonly sourceTree: string;
  readonly commit: string;
  readonly destinationBranch: string;
  readonly destinationHead: string;
  readonly reviewHash: string;
}
export interface WorktreeRecord {
  readonly id: string;
  readonly spec: string;
  readonly task: string;
  readonly branch: string;
  readonly base: string;
  readonly root: string | null;
  readonly status: WorktreeStatus;
  readonly portBase: number | null;
  readonly environment: Readonly<Record<string, string>>;
  readonly createdAt: string;
  readonly error: string | null;
  readonly ownsBranch: boolean;
  readonly ownsDirectory: boolean;
  readonly merge: WorktreeMergeReceipt | null;
}
export interface WorktreeState {
  readonly version: 1;
  readonly workspace: string;
  settings: WorktreeSettings;
  records: WorktreeRecord[];
}
export class WorktreeError extends Error {
  readonly code: "invalid_input" | "conflict" | "unavailable" | "unsafe" | "not_found";
  constructor(code: WorktreeError["code"], message: string) { super(message); this.code = code; this.name = "WorktreeError"; }
}
export interface ProjectPorts { readonly devPort?: number; readonly ports?: Readonly<Record<string, number>> }
export interface WorktreeFile {
  readonly path: string;
  readonly status: string;
  readonly beforeMode: string;
  readonly afterMode: string;
  readonly before: string;
  readonly after: string;
  readonly binary: boolean;
}
export interface WorktreeReview {
  readonly id: string;
  readonly reviewHash: string;
  readonly base: string;
  readonly sourceHead: string;
  readonly taskTree: string;
  readonly destinationHead: string;
  readonly destinationBranch: string;
  readonly sourceIndexHash: string;
  readonly destinationIndexHash: string;
  readonly files: readonly WorktreeFile[];
  readonly patch: string;
  readonly conflicts: readonly string[];
  readonly overlaps: readonly { readonly id: string; readonly paths: readonly string[] }[];
  readonly problems: readonly string[];
  readonly canMerge: boolean;
}
export interface WorktreeMergeResult { readonly commit: string; readonly retained: boolean; readonly cleanupReason: string | null }
