import { createHash } from "node:crypto";
import type { Db } from "./database.ts";
import { guarded } from "./errors.ts";

export type JobKind = "turn" | "subagent" | "spec" | "scheduled" | "monitor";
export type JobStatus = "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "blocked";
export interface JobLease { readonly owner: string; readonly fence: number }
export interface JobRecord {
  readonly id: string; readonly kind: JobKind; readonly scope: string; readonly turnId: string | null; readonly parentJob: string | null;
  readonly payload: unknown; readonly checkpoint: unknown; readonly status: JobStatus;
  readonly attempts: number; readonly fence: number; readonly leaseOwner: string | null; readonly leaseUntil: number | null;
  readonly createdAt: number; readonly updatedAt: number;
}
export interface DelegationRecord {
  readonly callId: string; readonly parentTurn: string; readonly childTurn: string; readonly attempt: string;
  readonly state: "pending" | "dispatched" | "returned" | "cancelled"; readonly result: unknown;
}
export class JobFenceError extends Error { override readonly name = "JobFenceError"; }
const terminal = new Set<JobStatus>(["completed", "failed", "cancelled", "blocked"]);
/** Private snapshots never leave the database through the queue metadata API. */
function json(value: unknown): string {
  const text = JSON.stringify(value);
  if (text === undefined || Buffer.byteLength(text) > 1_048_576) throw new Error("Job data exceeds the durable snapshot limit");
  return text;
}
export function jobFingerprint(value: unknown): string { return createHash("sha256").update(json(value)).digest("hex"); }
export function createJobStore(db: Db, audit?: (action: "create"|"claim"|"finish"|"cancel"|"release"|"block"|"reopen"|"delegate"|"adopt"|"pause", id: string, status?: JobStatus) => void) {
  const transaction = <T>(run: () => T): T => guarded("jobs.transaction", () => db.transaction(run)());
  const get = (id: string): JobRecord | undefined => {
    const row = db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as Record<string, unknown> | undefined;
    return row ? { id: String(row.id), kind: row.kind as JobKind, scope: String(row.scope), turnId: row.turn_id as string | null, parentJob: row.parent_job as string | null,
      payload: JSON.parse(String(row.payload)), checkpoint: JSON.parse(String(row.checkpoint)), status: row.status as JobStatus,
      attempts: Number(row.attempts), fence: Number(row.fence), leaseOwner: row.lease_owner as string | null, leaseUntil: row.lease_until as number | null,
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) } : undefined;
  };
  const forTurn = (id: string) => {
    const row = db.prepare("SELECT id FROM jobs WHERE turn_id=?").get(id) as { id: string } | undefined;
    return row ? get(row.id) : undefined;
  };
  const assertLease = (id: string, lease: JobLease, now: number) => {
    const job = get(id);
    if (!job || terminal.has(job.status) || job.leaseOwner !== lease.owner || job.fence !== lease.fence || (job.leaseUntil ?? 0) <= now)
      throw new JobFenceError("Durable job lease is no longer current");
    return job;
  };
  const delegation = (callId: string): DelegationRecord | undefined => {
    const row = db.prepare("SELECT * FROM job_delegations WHERE call_id=?").get(callId) as Record<string, unknown> | undefined;
    return row ? { callId: String(row.call_id), parentTurn: String(row.parent_turn), childTurn: String(row.child_turn), attempt: String(row.attempt),
      state: row.state as DelegationRecord["state"], result: row.result === null ? null : JSON.parse(String(row.result)) } : undefined;
  };
  const cancel = (id: string, now: number) => transaction(() => {
    const job = get(id);
    if (!job || terminal.has(job.status)) return;
    try { audit?.("cancel",id,"cancelled"); } catch { /* Safety cancellation remains available if evidence is unavailable. */ }
    db.prepare("UPDATE jobs SET status='cancelled',fence=fence+1,lease_owner=NULL,lease_until=NULL,updated_at=? WHERE id=?").run(now,id);
    const owned = db.prepare("SELECT id FROM jobs WHERE parent_job=?").all(id) as {id:string}[];
    for (const child of owned) cancel(child.id,now);
    if (job.turnId) {
      const children = db.prepare("SELECT child_turn FROM job_delegations WHERE parent_turn=? AND state!='cancelled'").all(job.turnId) as { child_turn: string }[];
      db.prepare("UPDATE job_delegations SET state='cancelled' WHERE parent_turn=?").run(job.turnId);
      for (const child of children) { const work = forTurn(child.child_turn); if (work) cancel(work.id,now); }
    }
  });
  return {
    transaction, get, forTurn, delegation, assertLease,
    create(input: { id: string; kind: JobKind; scope: string; payload: unknown; now: number; turnId?: string }): JobRecord {
      return transaction(() => {
        const payload = json(input.payload), prior = get(input.id);
        if (prior) {
          if (prior.kind !== input.kind || prior.scope !== input.scope || prior.turnId !== (input.turnId ?? null) || json(prior.payload) !== payload) throw new Error("Job identity already has a different admission");
          return prior;
        }
        audit?.("create",input.id,"queued");
        db.prepare("INSERT INTO jobs(id,kind,scope,turn_id,payload,status,created_at,updated_at) VALUES(?,?,?,?,?,'queued',?,?)")
          .run(input.id,input.kind,input.scope,input.turnId ?? null,payload,input.now,input.now);
        return get(input.id)!;
      });
    },
    list(limit = 100): readonly JobRecord[] {
      const rows = db.prepare("SELECT id FROM jobs ORDER BY created_at DESC,id LIMIT ?").all(Math.max(1,Math.min(500,Math.trunc(limit)))) as { id: string }[];
      return rows.map(row => get(row.id)!);
    },
    recoverable(kind?: JobKind): readonly JobRecord[] {
      const rows = db.prepare("SELECT id FROM jobs WHERE status IN ('queued','running','waiting') AND (? IS NULL OR kind=?) ORDER BY created_at,id").all(kind ?? null,kind ?? null) as { id: string }[];
      return rows.map(row => get(row.id)!);
    },
    claim(id: string, owner: string, now: number, ttl = 15_000, child = false): JobLease | undefined {
      return transaction(() => {
        const current = get(id);
        const parent = current?.parentJob ? get(current.parentJob) : undefined;
        if (current?.parentJob && (!parent || terminal.has(parent.status))) return undefined;
        // Work already owned by an active spec drains to its verification boundary.
        const draining = parent && !terminal.has(parent.status) && (parent.leaseUntil ?? 0) > now;
        if (!child && !draining && (db.prepare("SELECT paused FROM job_control WHERE id=1").get() as { paused: number }).paused) return undefined;
        const result = db.prepare("UPDATE jobs SET status='running',attempts=attempts+1,fence=fence+1,lease_owner=?,lease_until=?,updated_at=? WHERE id=? AND status IN ('queued','running','waiting') AND (lease_until IS NULL OR lease_until<=?)")
          .run(owner,now+ttl,now,id,now);
        if (result.changes) audit?.("claim",id,"running");
        return result.changes ? { owner, fence: get(id)!.fence } : undefined;
      });
    },
    heartbeat(id: string, lease: JobLease, now: number, ttl = 15_000): void {
      transaction(() => { assertLease(id,lease,now); db.prepare("UPDATE jobs SET lease_until=?,updated_at=? WHERE id=?").run(now+ttl,now,id); });
    },
    checkpoint(id: string, lease: JobLease, value: unknown, now: number, status: "running" | "waiting" = "running"): void {
      transaction(() => { assertLease(id,lease,now); db.prepare("UPDATE jobs SET checkpoint=?,status=?,updated_at=? WHERE id=?").run(json(value),status,now,id); });
    },
    finish(id: string, lease: JobLease, status: "completed" | "failed" | "blocked", now: number): void {
      transaction(() => { assertLease(id,lease,now); if(status === "completed") audit?.("finish",id,status); else { try { audit?.("finish",id,status); } catch { /* Keep failure settlement available. */ } } db.prepare("UPDATE jobs SET status=?,lease_owner=NULL,lease_until=NULL,updated_at=? WHERE id=?").run(status,now,id); });
    },
    release(id: string, lease: JobLease, now: number): void {
      transaction(() => {
        const job = get(id);
        if (job?.leaseOwner !== lease.owner || job.fence !== lease.fence || terminal.has(job.status)) return;
        db.prepare("UPDATE jobs SET lease_owner=NULL,lease_until=NULL,updated_at=? WHERE id=?").run(now,id);
      });
    },
    cancel,
    /** Startup coordinator rejects invalid admissions even while a dead worker's lease has time left. */
    block(id: string, now: number): void {
      transaction(() => {
        const job = get(id);
        if (!job || terminal.has(job.status)) return;
        const children = db.prepare("SELECT id FROM jobs WHERE parent_job=?").all(id) as {id:string}[];
        for (const child of children) cancel(child.id,now);
        try { audit?.("block",id,"blocked"); } catch { /* Safety block remains available. */ }
        db.prepare("UPDATE jobs SET status='blocked',fence=fence+1,lease_owner=NULL,lease_until=NULL,updated_at=? WHERE id=?").run(now,id);
      });
    },
    /** An explicit user resume is a new worker attempt, never an automatic retry. */
    reopen(id: string, now: number): void {
      transaction(() => {
        const job = get(id);
        if (!job || job.status !== "cancelled") return;
        if (job.parentJob && terminal.has(get(job.parentJob)?.status ?? "cancelled")) throw new JobFenceError("The owning job has stopped; start a new task instead");
        audit?.("reopen",id,"queued");
        db.prepare("UPDATE jobs SET status='queued',fence=fence+1,lease_owner=NULL,lease_until=NULL,updated_at=? WHERE id=?").run(now,id);
      });
    },
    assign(input: { callId: string; parentTurn: string; childTurn: string; attempt: string }): DelegationRecord {
      return transaction(() => {
        const existing = delegation(input.callId);
        if (existing) {
          if (existing.parentTurn !== input.parentTurn || existing.childTurn !== input.childTurn || existing.attempt !== input.attempt || existing.state === "cancelled") throw new JobFenceError("Delegation identity is no longer current");
          return existing;
        }
        const parent = forTurn(input.parentTurn), child = forTurn(input.childTurn);
        if (!parent || terminal.has(parent.status) || !child) throw new JobFenceError("Delegation has no active durable parent and child");
        audit?.("delegate",parent.id,"waiting");
        db.prepare("INSERT INTO job_delegations(call_id,parent_turn,child_turn,attempt,state) VALUES(?,?,?,?,'pending')").run(input.callId,input.parentTurn,input.childTurn,input.attempt);
        db.prepare("UPDATE jobs SET status='waiting' WHERE id=?").run(parent.id);
        return delegation(input.callId)!;
      });
    },
    adopt(parentId: string, childTurn: string, lease: JobLease, now: number): void {
      transaction(() => {
        assertLease(parentId,lease,now);
        const child = forTurn(childTurn);
        if (!child || child.parentJob && child.parentJob !== parentId) throw new JobFenceError("Turn already belongs to another durable job");
        audit?.("adopt",parentId);
        db.prepare("UPDATE jobs SET parent_job=? WHERE id=?").run(parentId,child.id);
      });
    },
    dispatched(callId: string): void { db.prepare("UPDATE job_delegations SET state='dispatched' WHERE call_id=? AND state='pending'").run(callId); },
    acceptReturn(callId: string, attempt: string, childTurn: string, result: unknown): unknown {
      return transaction(() => {
        const item = delegation(callId), parent = item && forTurn(item.parentTurn), child = forTurn(childTurn);
        if (!item || item.attempt !== attempt || item.childTurn !== childTurn || item.state === "cancelled" || !parent || terminal.has(parent.status) || !child || !terminal.has(child.status))
          throw new JobFenceError("Delegation return is stale or its parent is no longer waiting");
        if (item.state === "returned") return item.result;
        db.prepare("UPDATE job_delegations SET state='returned',result=? WHERE call_id=?").run(json(result),callId);
        return result;
      });
    },
    pause(paused: boolean): void { if(paused){try{audit?.("pause","queue","waiting");}catch{/* Safety pause remains available. */}}else audit?.("pause","queue","queued"); db.prepare("UPDATE job_control SET paused=? WHERE id=1").run(paused ? 1 : 0); },
    control(now = Date.now()): { paused: boolean; ready: boolean } {
      const paused = (db.prepare("SELECT paused FROM job_control WHERE id=1").get() as { paused: number }).paused === 1;
      const active = db.prepare("SELECT 1 FROM jobs WHERE status IN ('running','waiting') AND lease_owner IS NOT NULL AND lease_until>? LIMIT 1").get(now);
      return { paused, ready: !active };
    },
  };
}
export type JobStore = ReturnType<typeof createJobStore>;
