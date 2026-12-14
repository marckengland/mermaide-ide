import { describe, expect, it } from "vitest";
import { cliLaunchPlan } from "../src/chat/cli.ts";
const sessionId = "ses_00000000000000000000000001";
describe("Open in CLI launch plan", () => {
  it("passes every argument separately to the bundled Node without tokens or shell text", () => {
    const plan = cliLaunchPlan({ platform: "darwin", node: "/My App/core/node", entry: ["/My App/core/mermaide.mjs"], workspace: "/Workspace with spaces", dataDir: "/private/Core data", sessionId });
    expect(plan).toEqual({ name: "Mermaide CLI", shellPath: "/My App/core/node", shellArgs: ["/My App/core/mermaide.mjs", "attach", "--session", sessionId, "--workspace", "/Workspace with spaces", "--data-dir", "/private/Core data"], cwd: "/Workspace with spaces" });
    expect(plan).not.toHaveProperty("env");
  });
  it("fails closed for invalid sessions and unsupported Windows attachment", () => {
    const options = { platform: "linux" as const, node: "/node", entry: ["/cli"], workspace: "/ws", dataDir: "/data", sessionId };
    expect(() => cliLaunchPlan({ ...options, sessionId: "not-a-session;exec" })).toThrow(/session/i);
    expect(() => cliLaunchPlan({ ...options, platform: "win32" })).toThrow(/Windows/);
  });
});
