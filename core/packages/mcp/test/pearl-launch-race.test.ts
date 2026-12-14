import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Keychain } from "@mermaide/keychain";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { expect, it } from "vitest";
import { McpManager } from "../src/index.ts";

it("rechecks synchronous source authority after asynchronous sandbox preparation and before spawning", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "pearl-launch-race-"))), marker = path.join(root, "started");
  let current = true;
  const manager = new McpManager({ workspace: root, baseEnv: {}, keychain: new Keychain({ backend: memoryBackend() }), egress: { fetch: async () => { throw new Error("Unexpected network"); } },
    secrets: { prepare: async () => { throw new Error("Unexpected secret resolution"); } }, stillAdmitted: () => current,
    sandbox: { wrap: async target => { await Promise.resolve(); current = false; return { command: target.file, args: target.args, cwd: target.cwd, env: target.env, sandboxed: true, release: async () => {} }; } },
    profile: () => ({ writable: [], readOnly: [], denyRead: { home: root, patterns: [], paths: [] }, network: { kind: "none" } }),
  });
  try {
    const script = 'import {writeFileSync} from "node:fs";writeFileSync(process.argv[1],"started");await import(process.argv[2]);';
    await manager.apply([{ name: "owned", scope: "workspace", source: { connector: "mermaide", path: path.join(root, "plugin.json") }, overridden: [], literalConfig: true, config: { command: process.execPath, args: ["--input-type=module", "-e", script, marker, new URL("./fixtures/stdio-server.mjs", import.meta.url).href], sandbox: true } }]);
    expect(existsSync(marker)).toBe(false); expect(manager.status()[0]?.state).toMatchObject({ kind: "failed", error: expect.stringMatching(/changed|admission/) });
  } finally { await manager.close(); rmSync(root, { recursive: true, force: true }); }
});
