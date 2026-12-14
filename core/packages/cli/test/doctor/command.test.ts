import { expect, it } from "vitest";
import { parseCommand } from "../../src/args.ts";
import { formatDoctor, doctorExitCode } from "../../src/doctor/command.ts";
it("parses Doctor without accepting repair or upload options", () => {
  expect(parseCommand(["doctor", "--json", "--workspace", "/workspace", "--data-dir", "/private"])).toMatchObject({ ok: true, command: { kind: "doctor", args: { json: true, workspace: "/workspace", dataDir: "/private" } } });
  expect(parseCommand(["doctor", "--fix"]).ok).toBe(false); expect(parseCommand(["doctor", "--upload"]).ok).toBe(false);
});
it("prints each check, code and fix and distinguishes failures from warnings", () => {
  const report = { version: 1 as const, at: "2026-11-06T03:00:00.000Z", complete: true, checks: [{ id: "graph", category: "graph" as const, label: "Graph", status: "warn" as const, code: "unavailable" as const, fix: "Install the graph component." }] };
  expect(formatDoctor(report)).toContain("WARN"); expect(formatDoctor(report)).toContain("Install the graph component."); expect(doctorExitCode(report)).toBe(0);
  expect(doctorExitCode({ ...report, complete: false })).toBe(1);
  expect(doctorExitCode({ ...report, checks: [{ ...report.checks[0]!, status: "fail" }] })).toBe(1);
});
