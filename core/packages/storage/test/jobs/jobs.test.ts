import { afterEach, expect, it } from "vitest";
import { openDatabase, migrate, createJobStore } from "../../src/index.ts";
const databases: ReturnType<typeof openDatabase>[] = []; afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function fixture() { const db = openDatabase(":memory:"); databases.push(db); migrate(db); return { db, jobs: createJobStore(db) }; }
it("admits immutable work, rolls back transactions, and fences competing or expired leases", () => {
 const { jobs } = fixture(); const input = { id: "job_fixture", kind: "scheduled" as const, scope: "fixture", payload: { revision: "original" }, now: 100 };
 jobs.create(input); expect(jobs.create(input).payload).toEqual(input.payload); expect(() => jobs.create({ ...input, payload: { revision: "changed" } })).toThrow();
 expect(() => jobs.transaction(() => { jobs.create({ ...input, id: "job_rollback" }); throw new Error("crash before commit"); })).toThrow(); expect(jobs.get("job_rollback")).toBeUndefined();
 const first = jobs.claim(input.id, "worker-a", 100, 1000)!; expect(first).toBeDefined(); expect(jobs.claim(input.id, "worker-b", 101, 1000)).toBeUndefined();
 jobs.checkpoint(input.id, first, { accepted: "checkpoint" }, 200); const second = jobs.claim(input.id, "worker-b", 1201, 1000)!; expect(second.fence).toBeGreaterThan(first.fence);
 expect(() => jobs.finish(input.id, first, "completed", 1202)).toThrow(); expect(jobs.get(input.id)?.checkpoint).toEqual({ accepted: "checkpoint" }); jobs.finish(input.id, second, "completed", 1202); expect(jobs.get(input.id)?.status).toBe("completed");
});
it("persists dispatch pause and does not admit new root execution until resumed", () => {
 const { jobs } = fixture(); jobs.create({ id: "job_pause", kind: "scheduled", scope: "fixture", payload: {}, now: 0 }); jobs.pause(true);
 expect(jobs.claim("job_pause", "owner", 1)).toBeUndefined(); expect(jobs.control()).toMatchObject({ paused: true, ready: true }); jobs.pause(false); expect(jobs.claim("job_pause", "owner", 2)).toBeDefined();
 jobs.cancel("job_pause", 3); expect(jobs.get("job_pause")?.status).toBe("cancelled"); expect(jobs.claim("job_pause", "late", 4)).toBeUndefined();
});
it("treats a dead worker as drained only after its lease expires",()=>{
 const {jobs}=fixture();jobs.create({id:"job_expired",kind:"scheduled",scope:"fixture",payload:{},now:100});
 jobs.claim("job_expired","dead",100,1000);jobs.pause(true);
 expect(jobs.control(101)).toEqual({paused:true,ready:false});
 expect(jobs.control(1101)).toEqual({paused:true,ready:true});
});
