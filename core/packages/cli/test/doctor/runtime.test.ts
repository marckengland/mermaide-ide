import { expect, it } from "vitest";
import { createDoctorRuntime } from "../../src/doctor/runtime.ts";

it("diagnoses unavailable services without executing hooks or enabling MCP", async () => {
  const runtime = createDoctorRuntime({
    providers: { list: async () => ({ ok: true, value: [
      { id: "missing", credential: "missing", local: false }, { id: "ready", credential: "env", local: false }, { id: "rejected", credential: "keychain", local: false },
    ] }), check: async (id, options) => { expect(options.signal.aborted).toBe(false); return { ok: true, value: id === "ready" ? { status: "ok", models: 3, sample: [], catalogMatches: [] } : { status: "failed", reason: "unauthorized", message: "secret-body" } }; } },
    keychain: async () => false, sandbox: () => false, graph: () => "unavailable", nodeVersion: "24.21.0", coreVersion: "0.0.0", protocolVersion: 1, expectedProtocol: 1,
    configuration: () => ({ connectors: [{ id: "kiro", problems: 1 }], hooks: { problems: 2, count: 0 }, mcp: [{ name: "off", state: "disabled" }, { name: "broken", state: "failed" }], kinds: { skill: 1 } }),
    clean: text => text,
  });
  const report = await runtime.run();
  expect(report.checks.filter(check => check.category === "provider").map(check => [check.status, check.code])).toEqual([["warn", "not_configured"], ["pass", "ok"], ["fail", "denied"]]);
  expect(report.checks.find(check => check.category === "keychain")).toMatchObject({ status: "fail", code: "denied" });
  expect(report.checks.find(check => check.category === "sandbox")).toMatchObject({ status: "warn", code: "unavailable" });
  expect(report.checks.find(check => check.category === "graph")).toMatchObject({ status: "warn", code: "unavailable" });
  expect(report.checks.find(check => check.category === "connector")).toMatchObject({ status: "fail", code: "invalid" });
  expect(report.checks.find(check => check.category === "hook")).toMatchObject({ status: "fail", code: "invalid" });
  expect(report.checks.filter(check => check.category === "mcp").map(check => check.code)).toEqual(["disabled", "unreachable"]);
  expect(JSON.stringify(report)).not.toContain("secret-body");
});

it("reports incompatible versions and keeps provider discovery failures explicit", async () => {
  const runtime = createDoctorRuntime({ providers: { list: async () => { throw Error("sensitive-path"); }, check: async () => { throw Error("must not probe"); } }, keychain: async () => true,
    sandbox: () => true, graph: () => "unavailable", nodeVersion: "22.0.0", coreVersion: "0.0.0", protocolVersion: 99, expectedProtocol: 1,
    configuration: () => ({ connectors: [], hooks: { problems: 0, count: 0 }, mcp: [], kinds: {} }), clean: text => text });
  const report = await runtime.run();
  expect(report.complete).toBe(false); expect(report.checks.find(check => check.category === "version")).toMatchObject({ status: "fail", code: "incompatible" });
  expect(report.checks.find(check => check.id === "providers")).toMatchObject({ status: "fail", code: "error" }); expect(JSON.stringify(report)).not.toContain("sensitive-path");
});
it.each(["healthy","invalid","pending","limited"] as const)("checks the shared action audit chain without inference or repairs: %s",async state=>{
 const report=await createDoctorRuntime({providers:{list:async()=>({ok:true,value:[]}),check:async()=>{throw Error("no probe");}},keychain:async()=>true,sandbox:()=>true,graph:()=>"healthy",nodeVersion:"24.21.0",coreVersion:"0.0.0",protocolVersion:1,expectedProtocol:1,clean:text=>text,configuration:()=>({connectors:[],hooks:{problems:0,count:0},mcp:[],kinds:{}}),audit:()=>({state,entries:1,published:1,head:"a".repeat(64),checked:state==="healthy"?1:0,verification:"full",complete:state==="healthy"})}).run();
 expect(report.checks.find(c=>c.id==="audit.integrity")).toMatchObject({category:"audit",status:state==="healthy"?"pass":state==="limited"?"warn":"fail",code:state==="healthy"?"ok":state==="limited"?"timeout":state==="invalid"?"invalid":"unavailable"});if(state==="limited")expect(report.complete).toBe(false);
});
