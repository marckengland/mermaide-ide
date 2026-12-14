import { z } from "zod";
import { SpecIdSchema, SpecRoot, SpecTaskId, SpecSha256, SessionId, TaskCheckDiagnostic } from "./schemas.ts";

/** A workspace file changed. Refetch source-bound verification before displaying it. */
export const SPEC_SOURCE_CHANGED_EVENT = "mermaide.spec.source_changed";

export const SpecMapState = z.enum(["unverified", "missing_checks", "skipped", "failed", "stale", "verified"]);
export type SpecMapState = z.infer<typeof SpecMapState>;
const relativeFile = z.string().min(1).max(4096).refine((file) => !file.startsWith("/") && !file.includes("\\") && !file.includes(":") && !file.includes("\0") && file.split("/").every((part) => part !== ".." && part !== ""), "a workspace-relative file");
export const SpecMapSource = z.object({ file: relativeFile, line: z.number().int().nonnegative(), endLine: z.number().int().nonnegative(), sha256: SpecSha256 }).strict().refine((source) => source.endLine >= source.line, "endLine must follow line").meta({ id: "SpecMapSource" });
export type SpecMapSource = z.infer<typeof SpecMapSource>;
export const SpecMapNode = z.object({
  id: z.string().min(1).max(1000), kind: z.enum(["requirement", "criterion", "design", "task", "evidence"]), label: z.string().max(2000), state: SpecMapState, reason: z.string().max(2000), source: SpecMapSource.nullable(),
  receipt: z.object({ task: SpecTaskId, startedAt: z.iso.datetime(), sessionId: SessionId.optional() }).strict().nullable(),
  details: z.object({ command: z.string().max(4000).optional(), platform: z.string().max(200).optional(), at: z.iso.datetime().optional(), outcome: z.string().max(100).optional(), evidenceId: SpecSha256.optional(), approvedInputs: z.record(z.string().min(1).max(100), SpecSha256.nullable()).refine((inputs) => Object.keys(inputs).length <= 20).optional(), checkedInputs: z.record(z.string().min(1).max(100), SpecSha256).refine((inputs) => Object.keys(inputs).length <= 20).optional(), sourceRevision: z.string().max(500).nullable().optional(), sourceSha256: SpecSha256.optional(), diagnostic: TaskCheckDiagnostic.optional() }).strict().nullable(),
}).strict().meta({ id: "SpecMapNode" });
export type SpecMapNode = z.infer<typeof SpecMapNode>;
export const SpecMapEdge = z.object({ id: z.string().min(1).max(2000), from: z.string().min(1).max(1000), to: z.string().min(1).max(1000), kind: z.enum(["declared", "evidence"]), label: z.string().max(500), source: SpecMapSource.nullable() }).strict().meta({ id: "SpecMapEdge" });
export type SpecMapEdge = z.infer<typeof SpecMapEdge>;
export const SpecMapSnapshot = z.object({ spec: SpecIdSchema, root: SpecRoot, snapshotId: SpecSha256, nodes: z.array(SpecMapNode).max(200), edges: z.array(SpecMapEdge).max(2000), omitted: z.object({ nodes: z.number().int().nonnegative(), edges: z.number().int().nonnegative() }).strict(), generatedAt: z.iso.datetime() }).strict().meta({ id: "SpecMapSnapshot" });
export type SpecMapSnapshot = z.infer<typeof SpecMapSnapshot>;
export const SpecMapQuery = z.object({ root: SpecRoot.optional(), criterion: z.string().regex(/^R?\d+(?:\.\d+)?$/).max(50).optional(), task: SpecTaskId.optional(), state: SpecMapState.optional(), limit: z.coerce.number().int().min(1).max(200).optional() }).strict().meta({ id: "SpecMapQuery" });
export type SpecMapQuery = z.infer<typeof SpecMapQuery>;
