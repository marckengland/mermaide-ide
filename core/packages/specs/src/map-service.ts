import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { canonicalPath, isSubpath } from "@mermaide/policy";
import { SpecIdSchema, SpecMapQuery, SpecMapSnapshot, type Result, type TaskReceipt } from "@mermaide/protocol";
import { emptySourceIdentity, type SourceIdentity, type VerificationEvidence } from "./evidence.ts";
import { buildSpecMap, type SpecMapDocument, type SpecMapInput } from "./map.ts";
import { readSpecState, SPEC_DOCUMENTS, type SpecDocument } from "./spec-state.ts";
import { receiptOf } from "./runner.ts";

type MapError = { readonly kind: "invalid_input" | "not_found" | "storage" | "unavailable"; readonly message: string };
export interface SpecMapServiceOptions {
  readonly workspace: string;
  readonly readAllowed: (absolute: string) => boolean;
  readonly evidenceStore: { get(receiptKey: string): VerificationEvidence | undefined };
  readonly currentSource: () => Promise<SourceIdentity>;
}

/** Full read-policy-admitted inputs for the read-only map; no getSpec clipping or model calls. */
export function createSpecMapService(options: SpecMapServiceOptions): { get(id: string, query: SpecMapQuery): Promise<Result<SpecMapSnapshot, MapError>> } {
  const admitted = (file: string): string | undefined => {
    try {
      if (!options.readAllowed(file)) return undefined;
      const real = realpathSync.native(file);
      if (!isSubpath(canonicalPath(options.workspace), real) || !options.readAllowed(real)) return undefined;
      return real;
    } catch { return undefined; }
  };
  // Opening the admitted canonical file without following a final symlink closes the common
  // replacement race. Check admission again after the bounded file is read.
  const read = (file: string): string | undefined => {
    const real = admitted(file);
    if (!real) return undefined;
    let descriptor: number | undefined;
    try {
      descriptor = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW);
      const before = fstatSync(descriptor);
      if (!before.isFile() || before.size > 16 * 1024 * 1024) return undefined;
      const text = readFileSync(descriptor, "utf8");
      const after = fstatSync(descriptor);
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || admitted(file) !== real) return undefined;
      return text;
    } catch { return undefined; }
    finally { if (descriptor !== undefined) closeSync(descriptor); }
  };
  return {
    async get(id, rawQuery) {
      if (!SpecIdSchema.safeParse(id).success) return { ok: false, error: { kind: "not_found", message: "No such spec" } };
      const parsed = SpecMapQuery.safeParse(rawQuery);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      const query = parsed.data;
      for (const root of query.root ? [query.root] : [".mermaide/specs", ".kiro/specs"] as const) {
        const folder = path.join(options.workspace, root, id);
        const realFolder = admitted(folder);
        if (!realFolder) continue;
        try { if (!lstatSync(realFolder).isDirectory()) continue; } catch { continue; }
        const documents: Partial<Record<SpecDocument, SpecMapDocument>> = {};
        const unavailable: SpecDocument[] = [];
        for (const name of SPEC_DOCUMENTS) {
          const file = path.join(folder, `${name}.md`);
          if (!existsSync(file)) continue;
          const text = read(file);
          if (text === undefined) unavailable.push(name);
          else documents[name] = { file: path.relative(options.workspace, file).split(path.sep).join("/"), text };
        }
        if (Object.keys(documents).length === 0 && unavailable.length === 0) continue;
        const receipts: TaskReceipt[] = [];
        const latestRunStates: Record<string, NonNullable<SpecMapInput["latestRunStates"]>[string]> = {};
        let approvedInputs: Record<string, string | null> | undefined;
        const metadata = path.join(folder, "spec.json");
        // Parse exactly the admitted bytes. SpecEngine.locate refreshes state and can launch
        // model analysis, so the read-only map never calls it or the task receipt provider.
        const metadataText = read(metadata);
        if (metadataText !== undefined) {
          const state = readSpecState(metadata, metadataText);
          if (state.ok && !state.readOnly) {
            approvedInputs = Object.fromEntries(Object.entries(state.state.approvals).map(([document, approval]) => [document, approval?.sha256 ?? null]));
            for (const [task, runs] of Object.entries(state.state.runs ?? {})) {
              // spec.json appends runs: its last entry is authoritative even after clock
              // rollback or an external executor with a non-Core session identifier.
              const run = runs.at(-1);
              if (!run) continue;
              const receipt = receiptOf({ spec: id, root, task, run });
              if (receipt) receipts.push(receipt);
              else if (run.outcome === "failed" || run.verification === "failed" || run.attemptResults?.at(-1)?.checks.some((check) => ["failed", "timeout", "denied", "error"].includes(check.status))) latestRunStates[task] = { state: "failed", reason: "The latest recorded task run failed; its external or historical receipt is unavailable." };
              else if (run.verification === "skipped") latestRunStates[task] = { state: "skipped", reason: "The latest recorded checks were skipped; their external or historical receipt is unavailable." };
              else latestRunStates[task] = { state: "unverified", reason: "The latest recorded run has no compatible receipt provenance. Older passes are not reused." };
            }
          }
        }
        let currentSource = emptySourceIdentity();
        try { currentSource = await options.currentSource(); } catch { /* Incomplete identities never verify a pass. */ }
        const snapshot = buildSpecMap({ spec: id, root, documents, receipts, evidence: (key) => options.evidenceStore.get(key), currentSource, unavailable, latestRunStates, query, ...(approvedInputs ? { approvedInputs } : {}) });
        const validated = SpecMapSnapshot.safeParse(snapshot);
        if (!validated.success) return { ok: false, error: { kind: "storage", message: "The Spec Map projection could not be validated." } };
        return { ok: true, value: validated.data };
      }
      return { ok: false, error: { kind: "not_found", message: "No readable spec with that id" } };
    },
  };
}
