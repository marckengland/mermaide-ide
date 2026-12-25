import { describe, expect, it } from "vitest";
import { CliHandoff } from "../../src/chat/cli.ts";

const sessionId = "ses_00000000000000000000000001";
describe("host CLI handoff", () => {
  it("opens only a known persisted session on a healthy Core using structured terminal options", async () => {
    const launched: unknown[] = []; let healthy = false;
    const host = new CliHandoff({ platform: "darwin", node: "/bundle/node", entry: ["/bundle/mermaide.mjs"], workspace: "/workspace", dataDir: "/data", healthy: () => healthy, hasSession: (id) => id === sessionId, launch: (plan) => { launched.push(plan); } });
    expect(await host.open(sessionId)).toMatchObject({ ok: false, error: { status: 503 } }); expect(launched).toEqual([]);
    healthy = true; expect(await host.open("ses_00000000000000000000000002")).toMatchObject({ ok: false, error: { status: 404 } }); expect(launched).toEqual([]);
    expect(await host.open(sessionId)).toMatchObject({ ok: true }); expect(launched).toHaveLength(1); expect(launched[0]).toMatchObject({ shellPath: "/bundle/node", shellArgs: ["/bundle/mermaide.mjs", "attach", "--session", sessionId, "--workspace", "/workspace", "--data-dir", "/data"] });
  });
  it("opens only the known persisted session on Windows with structured attachment arguments", async () => {
    const launched: unknown[] = []; let healthy = false;
    const host = new CliHandoff({ platform: "win32", node: "C:\\Program Files\\Mermaide\\node.exe", entry: ["C:\\Program Files\\Mermaide\\cli.mjs"], workspace: "C:\\My Workspace", dataDir: "C:\\Private Data", healthy: () => healthy, hasSession: id => id === sessionId, launch: plan => { launched.push(plan); } });
    expect(await host.open(sessionId)).toMatchObject({ ok: false, error: { status: 503 } }); expect(launched).toEqual([]);
    healthy = true; expect(await host.open("ses_00000000000000000000000002")).toMatchObject({ ok: false, error: { status: 404 } }); expect(launched).toEqual([]);
    expect(await host.open(sessionId)).toMatchObject({ ok: true }); expect(launched).toHaveLength(1);
    expect(launched[0]).toMatchObject({ shellPath: "C:\\Program Files\\Mermaide\\node.exe", shellArgs: ["C:\\Program Files\\Mermaide\\cli.mjs", "attach", "--session", sessionId, "--workspace", "C:\\My Workspace", "--data-dir", "C:\\Private Data"] });
  });
});
