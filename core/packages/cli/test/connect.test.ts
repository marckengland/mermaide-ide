import { afterEach, expect, it } from "vitest";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { PROTOCOL_VERSION, type RunFile } from "@mermaide/protocol";
import { startAttachBroker } from "../src/attach-broker.ts";
import { connectCore } from "../src/connect.ts";
import { runFilePath, workspaceHash, writeRunFile } from "../src/runfile.ts";
import { grantWindowsReadToEveryone, revokeWindowsReadFromEveryone } from "../../storage/test/support/windows-acl.ts";
const roots: string[] = [], cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((close) => close())); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
async function liveCore() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "mermaide-connect-"))); roots.push(root); const workspace = path.join(root, "ws"), dataDir = path.join(root, "private"); mkdirSync(workspace); mkdirSync(dataDir, { mode: 0o700 });
  const token = randomBytes(32).toString("base64url"); let calls = 0;
  let run: RunFile;
  const server = createServer((request, response) => { calls++; if (request.headers.authorization !== "Bearer " + token) { response.writeHead(401).end(); return; } response.setHeader("content-type", "application/json"); response.end(JSON.stringify(request.url === "/v1/health" ? { healthy: true, version: "test", protocol: PROTOCOL_VERSION } : { version: run.version, protocol: run.protocol, pid: run.pid, workspace: run.workspace, workspaceHash: run.workspaceHash, startedAt: run.startedAt })); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
  run = { port: (server.address() as import("node:net").AddressInfo).port, pid: process.pid, workspace, workspaceHash: workspaceHash(workspace), tokenSha256: createHash("sha256").update(token).digest("hex"), protocol: PROTOCOL_VERSION, version: "test", startedAt: new Date().toISOString() };
  writeRunFile(runFilePath(dataDir, run.workspaceHash), run); const broker = await startAttachBroker({ dataDir, run, token }); cleanups.push(() => broker.close());
  return { workspace, dataDir, run, token, calls: () => calls };
}
it("authenticates an existing Core and detaches without stopping it", async () => {
  const fixture = await liveCore(), core = await connectCore({ workspace: fixture.workspace, dataDir: fixture.dataDir, startIfMissing: false });
  expect(core.owned).toBe(false); expect(core.run).toEqual(fixture.run); await core.close(); expect(fixture.calls()).toBe(2);
  const response = await fetch(`http://127.0.0.1:${fixture.run.port}/v1/health`, { headers: { authorization: "Bearer " + fixture.token } }); expect(response.status).toBe(200);
  expect(readFileSync(runFilePath(fixture.dataDir, fixture.run.workspaceHash), "utf8")).not.toContain(fixture.token);
});
it("refuses protocol mismatch and unsafe discovery before sending any HTTP credential", async () => {
  const fixture = await liveCore(), file = runFilePath(fixture.dataDir, fixture.run.workspaceHash);
  writeRunFile(file, { ...fixture.run, protocol: PROTOCOL_VERSION + 1 });
  await expect(connectCore({ workspace: fixture.workspace, dataDir: fixture.dataDir, startIfMissing: false })).rejects.toThrow(/protocol/i); expect(fixture.calls()).toBe(0);
  writeRunFile(file, fixture.run);
  if (process.platform === "win32") grantWindowsReadToEveryone(file); else chmodSync(file, 0o644);
  try { await expect(connectCore({ workspace: fixture.workspace, dataDir: fixture.dataDir, startIfMissing: false })).rejects.toThrow(/private|permission/i); expect(fixture.calls()).toBe(0); }
  finally { if (process.platform === "win32") revokeWindowsReadFromEveryone(file); }
});
it("does not start a replacement for a live Core with unavailable credentials", async () => {
  const fixture = await liveCore(); writeRunFile(runFilePath(fixture.dataDir, fixture.run.workspaceHash), { ...fixture.run, tokenSha256: "0".repeat(64) });
  await expect(connectCore({ workspace: fixture.workspace, dataDir: fixture.dataDir, startIfMissing: true, launch: { executable: "/never-launch", args: [] } })).rejects.toThrow(/credential|identity|attach/i); expect(fixture.calls()).toBe(0);
});
it("rejects an absent/stale owner without contacting its old port and supports cancellation", async () => {
  const fixture = await liveCore(); writeRunFile(runFilePath(fixture.dataDir, fixture.run.workspaceHash), { ...fixture.run, pid: 2_000_000_000 });
  await expect(connectCore({ workspace: fixture.workspace, dataDir: fixture.dataDir, startIfMissing: false })).rejects.toThrow(/not running|no.*Core|stale/i); expect(fixture.calls()).toBe(0);
  const controller = new AbortController(); controller.abort(); await expect(connectCore({ workspace: fixture.workspace, dataDir: fixture.dataDir, startIfMissing: false, signal: controller.signal })).rejects.toThrow();
});
