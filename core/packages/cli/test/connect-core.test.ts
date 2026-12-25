import { afterEach, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connectCore, type ConnectedCore } from "../src/connect.ts";
import { attachLocation, requestAttachCredentials } from "../src/attach-broker.ts";
import { readRunFile, runFilePath, workspaceHash } from "../src/runfile.ts";
const roots: string[] = [], connected: ConnectedCore[] = [];
afterEach(async () => { await Promise.all(connected.splice(0).map((core) => core.close())); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "mermaide-owned-"))); roots.push(root);
  const workspace = path.join(root, "workspace"), dataDir = path.join(root, "private"), home = path.join(root, "home"), record = path.join(root, "launch.json"), recorder = path.join(root, "record.mjs");
  mkdirSync(workspace); mkdirSync(home); writeFileSync(recorder, "import{writeFileSync}from'node:fs';writeFileSync(process.env.MERMAIDE_LAUNCH_RECORD,JSON.stringify({argv:process.argv,hasTokenEnv:process.env.MERMAIDE_CORE_TOKEN!==undefined}));");
  return { workspace, dataDir, record, launch: { executable: process.execPath, args: ["--import", pathToFileURL(recorder).href, fileURLToPath(new URL("../src/main.ts", import.meta.url))], env: { HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: path.join(home, ".mermaide"), MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", MERMAIDE_SANDBOX: "off", MERMAIDE_LAUNCH_RECORD: record } } };
}
it("starts one Core under concurrent clients, keeps attachment separate from ownership, and resumes after restart", async () => {
  const input = fixture();
  const cores = await Promise.all([connectCore({ ...input, startIfMissing: true }), connectCore({ ...input, startIfMissing: true })]); connected.push(...cores);
  expect(cores[0].run.pid).toBe(cores[1].run.pid); expect(cores.filter((core) => core.owned)).toHaveLength(1);
  const owner = cores.find((core) => core.owned)!, attached = cores.find((core) => !core.owned)!;
  const session = await owner.client.call("createSession", { body: { title: "CLI persisted session" } }); expect(session.ok).toBe(true); if (!session.ok) throw new Error("Session creation failed.");
  const launch = JSON.parse(readFileSync(input.record, "utf8")); expect(launch.hasTokenEnv).toBe(false); expect(JSON.stringify(launch.argv)).not.toContain(owner.token); expect(launch.argv).toContain("--token-fd");
  expect(readFileSync(runFilePath(input.dataDir, workspaceHash(input.workspace)), "utf8")).not.toContain(owner.token);
  await attached.close(); expect((await owner.client.call("health", {})).ok).toBe(true);
  const oldPid = owner.run.pid, socketPath = attachLocation({ dataDir: input.dataDir, workspaceHash: owner.run.workspaceHash }).socketPath;
  await owner.close(); expect(readRunFile(runFilePath(input.dataDir, owner.run.workspaceHash))).toBeUndefined(); if (process.platform === "win32") await expect(requestAttachCredentials({ dataDir: input.dataDir, run: owner.run })).rejects.toThrow(/attachment|credential|identity/);
  else expect(existsSync(socketPath)).toBe(false);
  const resumed = await connectCore({ ...input, sessionId: session.value.id, startIfMissing: true }); connected.push(resumed);
  expect(resumed.run.pid).not.toBe(oldPid); expect(resumed.token).not.toBe(owner.token);
  expect(await resumed.client.call("getSession", { params: { id: session.value.id } })).toMatchObject({ ok: true, value: { id: session.value.id, title: "CLI persisted session" } });
}, 30_000);
