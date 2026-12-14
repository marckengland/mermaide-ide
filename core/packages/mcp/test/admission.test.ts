import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { McpManager, type McpManagerOptions } from "../src/index.ts";

it("rechecks admission on apply, enable and reconnect before resolving secrets or starting transports", async () => {
  let admitted = false, calls = 0, secrets = 0;
  const manager = new McpManager({
    workspace: process.cwd(), egress: { fetch: async () => { throw new Error("Unexpected network"); } },
    keychain: {} as McpManagerOptions["keychain"],
    secrets: { prepare: async () => { secrets++; throw new Error("Secret resolution proves admission happened first"); } },
    sandbox: { wrap: async () => { throw new Error("Unexpected sandbox"); } },
    profile: () => { throw new Error("Unexpected profile"); }, baseEnv: {},
    admit: async (spec) => { calls++; expect(spec.source.path).toBe("/config/settings/mcp.json"); if (!admitted) throw new Error("Configuration is quarantined"); },
  });
  try {
    const server = { name: "reviewed", scope: "workspace" as const, source: { connector: "mermaide" as const, path: "/config/settings/mcp.json" }, overridden: [], config: { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/stdio-server.mjs", import.meta.url))] } };
    await manager.apply([server]);
    expect(manager.get("reviewed")?.state).toMatchObject({ kind: "failed", error: expect.stringContaining("quarantined") });
    expect(secrets).toBe(0);
    await manager.reconnect("reviewed");
    await manager.disable("reviewed"); await manager.enable("reviewed");
    expect(calls).toBe(3); expect(secrets).toBe(0);
    admitted = true; await manager.reconnect("reviewed");
    expect(calls).toBe(4); expect(secrets).toBe(1);
    expect(manager.get("reviewed")?.state).toMatchObject({ kind: "failed", error: expect.stringContaining("admission happened first") });
  } finally { await manager.close(); }
});

it("does not launch when disabled while asynchronous admission is pending", async () => {
  let release!: () => void, secrets = 0;
  const manager = new McpManager({ workspace: process.cwd(), egress: { fetch: async () => { throw new Error("Unexpected network"); } }, keychain: {} as McpManagerOptions["keychain"],
    secrets: { prepare: async () => { secrets++; throw new Error("Unexpected secret resolution"); } }, sandbox: { wrap: async () => { throw new Error("Unexpected sandbox"); } }, profile: () => { throw new Error("Unexpected profile"); }, baseEnv: {},
    admit: () => new Promise<void>((resolve) => { release = resolve; }),
  });
  try {
    const applying = manager.apply([{ name: "reviewed", scope: "workspace", source: { connector: "mermaide" as const, path: "/config/settings/mcp.json" }, overridden: [], config: { command: process.execPath } }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await manager.disable("reviewed"); release(); await applying;
    expect(secrets).toBe(0); expect(manager.get("reviewed")?.state.kind).toBe("disabled");
  } finally { await manager.close(); }
});
