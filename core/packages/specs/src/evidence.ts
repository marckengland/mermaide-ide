import { createHash, randomUUID } from "node:crypto";
import { constants, linkSync, lstatSync, mkdirSync, openSync, closeSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { TaskCheck as CheckSchema, type TaskCheck, type TaskReceipt } from "@mermaide/protocol";
import { relativeInside } from "@mermaide/policy";
import { withoutTaskStatuses } from "./impact.ts";
import { documentHash, SPEC_DOCUMENTS } from "./spec-state.ts";

export interface SourceIdentity {
  readonly revision: string | null;
  readonly contentSha256: string;
  readonly complete: boolean;
}

export interface SourceIdentityPort {
  capture(signal?: AbortSignal): Promise<SourceIdentity>;
}

export interface VerificationEvidence {
  readonly version: 1;
  readonly id: string;
  readonly receiptKey: string;
  readonly approvedInputs: Record<string, string | null>;
  readonly checkedInputs: Record<string, string>;
  readonly source: SourceIdentity;
  readonly platform: { readonly os: string; readonly arch: string; readonly node: string };
  readonly at: string;
  readonly outcome: TaskReceipt["outcome"];
  readonly commands: readonly TaskCheck[];
  readonly claims: readonly { readonly criterion: string; readonly check: string }[];
}

export function receiptEvidenceKey(receipt: Pick<TaskReceipt, "root" | "spec" | "task" | "startedAt"> & { readonly sessionId: string }): string {
  return documentHash(JSON.stringify([receipt.root, receipt.spec, receipt.task, receipt.sessionId, receipt.startedAt]));
}

const HASH = /^[a-f0-9]{64}$/;
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const short = (value: unknown): value is string => typeof value === "string" && value.length <= 20_000;
function valid(value: unknown): value is VerificationEvidence {
  if (!record(value) || value.version !== 1 || !short(value.id) || !HASH.test(value.id) || value.id !== value.receiptKey) return false;
  if (!record(value.approvedInputs) || !record(value.checkedInputs)) return false;
  if (Object.keys(value.approvedInputs).length > 20 || Object.keys(value.checkedInputs).length > 20) return false;
  if (!Object.values(value.approvedInputs).every((hash) => hash === null || (typeof hash === "string" && HASH.test(hash)))) return false;
  if (!Object.values(value.checkedInputs).every((hash) => typeof hash === "string" && HASH.test(hash))) return false;
  if (!record(value.source) || !(value.source.revision === null || short(value.source.revision)) || typeof value.source.contentSha256 !== "string" || !HASH.test(value.source.contentSha256) || typeof value.source.complete !== "boolean") return false;
  if (!record(value.platform) || ![value.platform.os, value.platform.arch, value.platform.node].every(short)) return false;
  if (!short(value.at) || !Number.isFinite(Date.parse(value.at)) || !["passed", "failed", "blocked", "stopped"].includes(String(value.outcome))) return false;
  if (!Array.isArray(value.commands) || value.commands.length > 100 || !value.commands.every((check) => CheckSchema.safeParse(check).success)) return false;
  return Array.isArray(value.claims) && value.claims.length <= 1000 && value.claims.every((claim) => record(claim) && short(claim.criterion) && short(claim.check));
}

/** Supplemental immutable facts. Receipts in spec.json remain the authority for runs. */
export class EvidenceStore {
  readonly directory: string;
  constructor(directory: string) { this.directory = directory; }

  get(receiptKey: string): VerificationEvidence | undefined {
    if (!HASH.test(receiptKey)) return undefined;
    let fd: number | undefined;
    try {
      const file = path.join(this.directory, `${receiptKey}.json`);
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > 1_000_000) return undefined;
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
      return valid(parsed) && parsed.receiptKey === receiptKey ? parsed : undefined;
    } catch { return undefined; }
    finally { if (fd !== undefined) closeSync(fd); }
  }

  put(evidence: VerificationEvidence): void {
    if (!valid(evidence)) throw new Error("Invalid verification evidence");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temp = path.join(this.directory, `.${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, `${JSON.stringify(evidence)}\n`, { flag: "wx", mode: 0o600 });
      // A hard link publishes complete bytes atomically and refuses replacement.
      linkSync(temp, path.join(this.directory, `${evidence.receiptKey}.json`));
    } finally { try { unlinkSync(temp); } catch { /* Nothing was published. */ } }
  }
}

/** Current checked document identities, with managed task markers normalized. */
export function normalizedCheckedInputs(directory: string, readAccess?: (absolute: string) => { readonly allowed: boolean }): Record<string, string> {
  const hashes: Record<string, string> = {};
  if (lstatSync(directory).isSymbolicLink()) throw new Error("Spec directory unavailable");
  const canonicalDirectory = realpathSync(directory);
  for (const document of SPEC_DOCUMENTS) {
    const file = path.join(directory, `${document}.md`);
    let stat;
    try { stat = lstatSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    if (!stat.isFile() || !relativeInside(canonicalDirectory, realpathSync(file)) || (readAccess && (!readAccess(file).allowed || !readAccess(realpathSync(file)).allowed))) throw new Error("Spec input unavailable");
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const bytes = readFileSync(fd);
      hashes[document] = documentHash(document === "tasks" ? withoutTaskStatuses(bytes.toString("utf8")) : bytes);
    } finally { closeSync(fd); }
  }
  return hashes;
}

export const emptySourceIdentity = (): SourceIdentity => ({ revision: null, contentSha256: createHash("sha256").digest("hex"), complete: false });
