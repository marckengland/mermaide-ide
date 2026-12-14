import { describe, expect, it } from "vitest";
import { StorageMaintenance } from "../src/storage/maintenance.ts";

describe("native storage orchestration", () => {
  it("keeps Core offline through preview and exact approval, then restarts on success or cancellation", async () => {
    const trace: string[] = [], requests: string[][] = [];
    const plan = { id: "a".repeat(32), approvalHash: "b".repeat(64), candidates: [{ id: "one", path: "graph/old", bytes: 123, reason: "Old cache" }], protectedRecords: 2, notice: "Keep a backup before deleting restorable records." };
    const maintenance = new StorageMaintenance({
      offline: async run => { trace.push("stop"); try { return await run(); } finally { trace.push("restart"); } },
      run: async args => { requests.push([...args]); trace.push(args[0]!); return args[0] === "clean-plan" ? plan : { recoveryId: "c".repeat(32), reclaimedBytes: 0, recoverableBytes: 123 }; },
      pickMode: async () => "retention", reviewCleanup: async preview => { expect(preview).toEqual(plan); trace.push("review"); return "keep"; },
      saveArchive: async () => null, openArchive: async () => null, reviewImport: async () => null, notify: () => {},
    });
    await maintenance.clean("code_graph");
    expect(trace).toEqual(["stop", "clean-plan", "review", "clean-apply", "restart"]);
    expect(requests[1]).toEqual(["clean-apply", plan.id, "--approve", plan.approvalHash, "--confirm", "--recovery", "keep"]);
    requests.length = 0; trace.length = 0;
    await maintenance.export(); expect(trace).toEqual([]); expect(requests).toEqual([]);
  });
  it("restarts after offline refusal and never applies an unreviewed import or accepts webview paths", async () => {
    const calls: string[][] = [], trace: string[] = [];
    const maintenance = new StorageMaintenance({
      offline: async run => { trace.push("stop"); try { return await run(); } finally { trace.push("restart"); } },
      run: async args => { calls.push([...args]); if (args[0] === "inspect") return { manifest: { files: [{ path: "models.yaml" }], omissions: [], databases: [] }, manifestSha256: "b".repeat(64) }; throw new Error("Another Core owns this data"); },
      pickMode: async () => "all", reviewCleanup: async () => "discard", saveArchive: async () => "/native-picked.mermaide-backup", openArchive: async () => "/native-import.mermaide-backup", reviewImport: async () => null, notify: () => {},
    });
    await expect(maintenance.export()).rejects.toThrow(/Another Core/); expect(trace).toEqual(["stop", "restart"]);
    trace.length = 0; await maintenance.import(); expect(trace).toEqual([]); expect(calls.some(args => args[0] === "import")).toBe(false);
    await expect(maintenance.clean("../../outside" as never)).rejects.toThrow(/category/i);
  });
});

it("offers import commit or rollback before restarting Core, so undo cannot be invalidated by its own startup", async () => {
  const trace:string[]=[], calls:string[][]=[], id="c".repeat(32);
  const maintenance=new StorageMaintenance({
    offline:async run=>{trace.push("stop");try{return await run();}finally{trace.push("restart");}},
    run:async args=>{calls.push([...args]);trace.push(args[0]!);if(args[0]==="inspect")return{manifest:{files:[],omissions:[],databases:[]},manifestSha256:"b".repeat(64)};return{recoveryId:id};},
    pickMode:async()=>null,reviewCleanup:async()=>null,saveArchive:async()=>null,openArchive:async()=>"/native-picked.mermaide-backup",reviewImport:async()=>({}),
    reviewInstalledImport:async()=>{trace.push("review-installed");return"undo";},notify:()=>{},
  });
  await maintenance.import();
  expect(trace).toEqual(["inspect","stop","import","review-installed","undo","restart"]);
  expect(calls.find(args=>args[0]==="undo")).toEqual(["undo",id]);
});
