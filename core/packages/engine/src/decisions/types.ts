import type { DecisionAnswer, DecisionMode, DecisionPointId, DecisionRequest, DecisionValue } from "@mermaide/protocol";
export type { DecisionAnswer, DecisionMode, DecisionPointId, DecisionRequest, DecisionValue } from "@mermaide/protocol";

export type ProbabilitySource = "stated" | "token-logprobs" | "backend";
export type ProbabilityEvidence = import("@mermaide/protocol").ProbabilityEvidence;
export type DecisionReason = "off" | "shadow" | "timeout" | "cancelled" | "error" | "invalid" | "low_confidence" | "local_only" | "unsafe" | "capacity" | "storage_unavailable";
export interface DecisionApplication {
  /** Retained predictions must still match their own point settings at application/dispatch. */
  current(): "cancelled" | "local_only" | null;
  /** Persist an idempotent consumer rejection without replacing prediction evidence. */
  reject(reason: "cancelled" | "local_only"): void;
}
export interface DecisionContext {
  readonly workspaceHash: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly messageId: string | null;
  readonly localOnly: boolean;
  readonly signal: AbortSignal;
  /** Auxiliary operation lifetime; cache-only identity, never a replacement for attribution. */
  readonly cacheScope?: AbortSignal;
  /** Process-local identity for operation-owned model admission. */
  readonly modelOperation?: symbol;
  /** Recheck live ownership/configuration; use local_only for a new privacy restriction. */
  readonly isCurrent?: () => boolean | "cancelled" | "local_only";
  readonly capture?: (application: DecisionApplication) => void;
  readonly fallback: Readonly<Record<string, DecisionValue>>;
  /** Only choices admitted by deterministic code may be returned as effective selections. */
  readonly eligible: Readonly<Record<string, readonly DecisionValue[]>>;
  /** Continuous score means require explicit deterministic bounds, separate from discrete options. */
  readonly scoreRanges?: Readonly<Record<string, { readonly min: number; readonly max: number }>>;
  readonly verificationPassed?: boolean;
  readonly permissionFloor?: "allow" | "ask" | "deny";
}
export type DecisionBackendContext = Pick<DecisionContext, "sessionId" | "turnId" | "modelOperation"> & {
  readonly signal: AbortSignal;
  readonly beforeDispatch?: () => void;
};
export interface DecisionBackend {
  readonly id: string;
  /** Includes the configured model chain and relevant catalog/configuration revision. */
  readonly identity: string;
  readonly local: boolean;
  run(request: DecisionRequest, context: DecisionBackendContext): Promise<{
    readonly response: unknown;
    readonly model: string;
    readonly sources?: Readonly<Record<string, ProbabilitySource>>;
  }>;
}
export interface DecisionSettings { readonly mode?: DecisionMode; readonly revision?: number; readonly timeoutMs?: number }
export interface DecisionResult {
  readonly id: string | null;
  readonly point: DecisionPointId;
  readonly mode: DecisionMode;
  /** Internal consumer provenance; omitted from persisted/public decision receipts. */
  readonly settingsKnown?: boolean;
  readonly prediction: Readonly<Record<string, DecisionAnswer>> | null;
  readonly effective: Readonly<Record<string, DecisionValue>>;
  readonly provenance: Readonly<Record<string, ProbabilityEvidence>>;
  readonly reason: DecisionReason | null;
  readonly questionReasons?: Readonly<Record<string, DecisionReason | null>>;
  readonly acted: boolean;
  readonly latencyMs: number;
  readonly cached: boolean;
  readonly permission?: "allow" | "ask" | "deny";
}
export interface DecisionLog extends Omit<DecisionResult, "id" | "settingsKnown"> {
  readonly id: string;
  readonly workspaceHash: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly messageId: string | null;
  readonly atMs: number;
  readonly backend: string;
  readonly model: string | null;
  readonly backendIdentity?: string;
  readonly stateHash: string;
  readonly schemaHash: string;
  readonly inputHash?: string;
  readonly inputSchemaHash?: string;
  readonly state: string;
  readonly questions: DecisionRequest["questions"];
  readonly fallback: Readonly<Record<string, DecisionValue>>;
}
