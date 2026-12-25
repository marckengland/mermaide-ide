import { describe, expect, it } from "vitest";
import { cliLaunchPlan } from "../src/chat/cli.ts";
const sessionId = "ses_00000000000000000000000001";
describe("Open in CLI launch plan", () => {
  it("passes every argument separately to the bundled Node without tokens or shell text", () => {
    const plan = cliLaunchPlan({ platform: "darwin", node: "/My App/core/node", entry: ["/My App/core/mermaide.mjs"], workspace: "/Workspace with spaces", dataDir: "/private/Core data", sessionId });
    expect(plan).toEqual({ name: "Mermaide CLI", shellPath: "/My App/core/node", shellArgs: ["/My App/core/mermaide.mjs", "attach", "--session", sessionId, "--workspace", "/Workspace with spaces", "--data-dir", "/private/Core data"], cwd: "/Workspace with spaces" });
    expect(plan).not.toHaveProperty("env");
  });
  it("fails closed for invalid sessions and passes Windows paths as separate arguments", () => {
    const options = { platform: "linux" as const, node: "/node", entry: ["/cli"], workspace: "/ws", dataDir: "/data", sessionId };
    expect(() => cliLaunchPlan({ ...options, sessionId: "not-a-session;exec" })).toThrow(/session/i);
    const windows = cliLaunchPlan({ ...options, platform: "win32", node: "C:\\Program Files\\Mermaide\\node.exe", entry: ["C:\\Program Files\\Mermaide\\mermaide.mjs"], workspace: "C:\\My Workspace", dataDir: "C:\\Private Data" });
    expect(windows).toEqual({ name: "Mermaide CLI", shellPath: "C:\\Program Files\\Mermaide\\node.exe", shellArgs: ["C:\\Program Files\\Mermaide\\mermaide.mjs", "attach", "--session", sessionId, "--workspace", "C:\\My Workspace", "--data-dir", "C:\\Private Data"], cwd: "C:\\My Workspace" });
    expect(windows).not.toHaveProperty("env");
    expect(() => cliLaunchPlan({ ...options, platform: "win32", sessionId: "not-a-session;exec" })).toThrow(/session/i);
  });
});
