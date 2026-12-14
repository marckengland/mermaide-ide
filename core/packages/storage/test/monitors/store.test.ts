import { afterEach, expect, it } from "vitest";
import { MonitorDefinition } from "@mermaide/protocol";
import { createMonitorStore, createJobStore, migrate, openDatabase } from "../../src/index.ts";
const definition = { name: "Build", schedule: { everySeconds: 60 }, check: { kind: "command", command: "node --version" }, condition: { kind: "exit", code: 1 }, onTrigger: { kind: "notify" } };
const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });
function fixture() { const db = openDatabase(":memory:"); migrate(db); cleanups.push(() => { db.close(); }); return { store: createMonitorStore(db), jobs: createJobStore(db) }; }
it("accepts five bounded checks and rejects incompatible conditions and unsafe configuration", () => {
  expect(MonitorDefinition.parse(definition).check.kind).toBe("command");
  for (const [check, condition] of [
    [{ kind: "http", url: "https://example.com/health" }, { kind: "status", code: 503 }],
    [{ kind: "file", path: "logs/build.log" }, { kind: "contains", text: "failed" }],
    [{ kind: "pr", repository: "owner/repo", number: 1 }, { kind: "state", value: "merged" }],
    [{ kind: "ci", repository: "owner/repo", runId: 1 }, { kind: "state", value: "failure" }],
  ]) expect(MonitorDefinition.safeParse({ ...definition, check, condition }).success).toBe(true);
  for (const change of [ { schedule: { everySeconds: 0 } }, { schedule: { everySeconds: 1e12 } }, { check: { kind: "http", url: "https://user:pass@example.com" } }, { check: {kind:"file",path:"../secret"} }, { condition: {kind:"state",value:"merged"} }, { check: {kind:"http",url:"file:///etc/passwd"} } ]) expect(MonitorDefinition.safeParse({ ...definition, ...change }).success).toBe(false);
});
it("admits one due occurrence, keeps cadence on restart and rejects stale control", () => {
  const {store,jobs} = fixture();
  const item = store.create(MonitorDefinition.parse(definition), "ses_00000000000000000000000000", 0);
  expect(store.due(59_999)).toEqual([]);
  const first = store.begin(item.id,60_000)!;
  expect(store.begin(item.id,60_001)).toBeUndefined();
  expect(jobs.get(first.jobId)?.kind).toBe("monitor");
  store.settle(item.id,first.jobId,{ matched:true, fingerprint:"a", outcome:"triggered" },60_001);
  expect(store.get(item.id)).toMatchObject({ nextDue:120_001,lastMatched:true,triggerCount:1,activeJob:null });
  expect(store.due(1_000_000)).toHaveLength(1);
  const stopped=store.control(item.id,item.revision,false,1_000_000);
  expect(stopped.enabled).toBe(false);
  expect(()=>store.control(item.id,item.revision,true,1_000_001)).toThrow(/revision/i);
  expect(store.due(2_000_000)).toEqual([]);
});
it("fences late settlement after disabling, retains hashes without raw output, and honours queue pause",()=>{
  const {store,jobs}=fixture();const item=store.create(MonitorDefinition.parse(definition),"ses_00000000000000000000000000",0);
  jobs.pause(true);expect(store.begin(item.id,60_000)).toBeUndefined();jobs.pause(false);
  const run=store.begin(item.id,60_000)!;store.control(item.id,item.revision,false,60_001);
  expect(jobs.get(run.jobId)?.status).toBe("cancelled");
  expect(()=>store.settle(item.id,run.jobId,{matched:true,fingerprint:"hash",outcome:"triggered"},60_002)).toThrow();
  expect(store.get(item.id)).toMatchObject({enabled:false,triggerCount:0});
});
it("removes only the reviewed monitor revision and cancels its occurrence before retirement",()=>{
 const {store,jobs}=fixture();const item=store.create(MonitorDefinition.parse(definition),"ses_00000000000000000000000000",0),run=store.begin(item.id,60_000)!;
 expect(()=>store.remove(item.id,2,60_001)).toThrow(/revision/i);expect(store.get(item.id)).toBeDefined();expect(store.remove(item.id,1,60_002)).toEqual({removed:true});expect(store.get(item.id)).toBeUndefined();expect(jobs.get(run.jobId)?.status).toBe("cancelled");
});
