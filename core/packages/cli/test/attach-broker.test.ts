import { afterEach, expect, it } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { createConnection } from "node:net";
import { PROTOCOL_VERSION, type RunFile } from "@mermaide/protocol";
import { attachLocation, requestAttachCredentials, startAttachBroker } from "../src/attach-broker.ts";
const roots: string[] = [], brokers: { close(): Promise<void> }[] = [];
afterEach(async () => { await Promise.all(brokers.splice(0).map((broker) => broker.close())); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const dataDir = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-attach-"))); roots.push(dataDir);
  const token = randomBytes(32).toString("base64url");
  const run: RunFile = { workspace: dataDir, workspaceHash: randomBytes(16).toString("hex"), port: 12345, pid: process.pid, protocol: PROTOCOL_VERSION, version: "test", startedAt: new Date().toISOString(), tokenSha256: createHash("sha256").update(token).digest("hex") };
  return { dataDir, token, run };
}
it.skipIf(process.platform === "win32")("exchanges launch-bound credentials only over a short private socket and cleans up", async () => {
  const input = fixture(), broker = await startAttachBroker(input); brokers.push(broker);
  expect(Buffer.byteLength(broker.socketPath)).toBeLessThan(104);
  expect(lstatSync(broker.directory).mode & 0o777).toBe(0o700); expect(lstatSync(broker.socketPath).mode & 0o777).toBe(0o600);
  expect(await requestAttachCredentials(input)).toEqual({ token: input.token, run: input.run });
  await broker.close(); expect(existsSync(broker.socketPath)).toBe(false); await broker.close();
});
it.skipIf(process.platform === "win32")("refuses forged launch metadata, token hashes, and duplicate live endpoints", async () => {
  const input = fixture(), broker = await startAttachBroker(input); brokers.push(broker);
  await expect(requestAttachCredentials({ ...input, run: { ...input.run, startedAt: "2000-01-01T00:00:00.000Z" } })).rejects.toThrow(/identity|launch/i);
  await expect(requestAttachCredentials({ ...input, run: { ...input.run, tokenSha256: "0".repeat(64) } })).rejects.toThrow(/credential|identity|hash/i);
  await expect(startAttachBroker(input)).rejects.toThrow(/live|already|running|use/i);
});
it.skipIf(process.platform === "win32")("refuses unsafe socket objects and aborts an in-flight request", async () => {
  const input = fixture(), broker = await startAttachBroker(input); brokers.push(broker);
  chmodSync(broker.socketPath, 0o666); await expect(requestAttachCredentials(input)).rejects.toThrow(/private|permission|mode/i); chmodSync(broker.socketPath, 0o600);
  const controller = new AbortController(); controller.abort(); await expect(requestAttachCredentials({ ...input, signal: controller.signal })).rejects.toThrow(/abort|cancel/i);
  await broker.close(); const { socketPath } = attachLocation({ dataDir: input.dataDir, workspaceHash: input.run.workspaceHash }); symlinkSync(path.join(input.dataDir, "missing"), socketPath);
  try { await expect(startAttachBroker(input)).rejects.toThrow(/socket|link|unsafe/i); } finally { rmSync(socketPath); }
});
it.skipIf(process.platform === "win32")("closes oversized and malformed clients without revealing the credential", async () => {
  const input = fixture(), broker = await startAttachBroker(input); brokers.push(broker);
  const reply = await new Promise<string>((resolve, reject) => { const socket = createConnection(broker.socketPath); let result = ""; socket.on("connect", () => socket.write("x".repeat(5000))); socket.on("data", (chunk) => result += chunk.toString()); socket.on("error", reject); socket.on("close", () => resolve(result)); });
  expect(reply).not.toContain(input.token); expect(reply.length).toBeLessThan(100);
});
