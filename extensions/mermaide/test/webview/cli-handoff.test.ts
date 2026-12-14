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
  it("never creates an attach terminal on Windows", async () => {
    let launched = false; const host = new CliHandoff({ platform: "win32", node: "node.exe", entry: ["cli.mjs"], workspace: "C:\\workspace", dataDir: "C:\\data", healthy: () => true, hasSession: () => true, launch: () => { launched = true; } });
    expect(await host.open(sessionId)).toMatchObject({ ok: false }); expect(launched).toBe(false);
  });
});
