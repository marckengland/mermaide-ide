import { describe, expect, it } from "vitest";
import { DoctorRegistry } from "../../src/doctor/registry.ts";

describe("Doctor checks", () => {
  it("honors cancellation between scheduling and starting a check", async () => {
    const registry = new DoctorRegistry(), controller = new AbortController(); let invoked = false;
    registry.register({ id: "credentials", category: "keychain", label: "Credentials", fix: "Review access.", run: async () => { invoked = true; return { status: "pass", code: "ok" }; } });
    const pending = registry.run(controller.signal); controller.abort(); const report = await pending;
    expect(invoked).toBe(false); expect(report.checks[0]?.code).toBe("cancelled");
  });
  it("preserves individual failures and fixes without disclosing thrown content", async () => {
    const registry = new DoctorRegistry();
    registry.register({ id: "sandbox", category: "sandbox", label: "Sandbox", fix: "Enable the OS sandbox.", run: async () => ({ status: "pass", code: "ok" }) });
    registry.register({ id: "connector", category: "connector", label: "Connectors", fix: "Review connector errors.", run: async () => { throw new Error("private-file-content-and-token"); } });
    const report = await registry.run();
    expect(report.checks.map(check => [check.id, check.status, check.code, check.fix])).toEqual([
      ["sandbox", "pass", "ok", "Enable the OS sandbox."], ["connector", "fail", "error", "Review connector errors."],
    ]);
    expect(report.complete).toBe(false);
    expect(JSON.stringify(report)).not.toContain("private-file-content");
    expect(() => registry.register({ id: "sandbox", category: "sandbox", label: "Duplicate", fix: "Fix.", run: async () => ({ status: "pass", code: "ok" }) })).toThrow();
  });

  it("cancels a timed-out check and continues to the next check", async () => {
    const registry = new DoctorRegistry({ timeoutMs: 20, concurrency: 1 }); let cancelled = false;
    registry.register({ id: "provider", category: "provider", label: "Provider", fix: "Check reachability.", run: signal => new Promise(resolve => signal.addEventListener("abort", () => { cancelled = true; resolve({ status: "warn", code: "cancelled" }); }, { once: true })) });
    registry.register({ id: "version", category: "version", label: "Version", fix: "Update Core.", run: async () => ({ status: "pass", code: "ok" }) });
    const report = await registry.run();
    expect(cancelled).toBe(true); expect(report.checks[0]).toMatchObject({ status: "warn", code: "timeout" });
    expect(report.checks[1]).toMatchObject({ status: "pass", code: "ok" }); expect(report.complete).toBe(false);
  });

  it("does not start checks after cancellation and caps concurrent operations", async () => {
    const controller = new AbortController(), registry = new DoctorRegistry({ concurrency: 2 }); let active = 0, peak = 0, invoked = 0;
    for (let index = 0; index < 6; index++) registry.register({ id: `check.${index}`, category: "mcp", label: "MCP", fix: "Review MCP.", run: async () => { invoked++; peak = Math.max(peak, ++active); await new Promise(resolve => setTimeout(resolve, 5)); active--; return { status: "pass", code: "ok" }; } });
    expect((await registry.run()).complete).toBe(true); expect(peak).toBe(2);
    controller.abort(); const report = await registry.run(controller.signal);
    expect(invoked).toBe(6); expect(report.complete).toBe(false); expect(report.checks.every(check => check.code === "cancelled")).toBe(true);
  });
});
