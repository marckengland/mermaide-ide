import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Keychain, memoryBackend } from "@mermaide/keychain";
import { CompanionStore } from "../src/companion-store.ts";
import { verifyWindowsPrivatePath } from "../../storage/src/windows-privacy.ts";
import { grantWindowsReadToEveryone, revokeWindowsReadFromEveryone } from "../../storage/test/support/windows-acl.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const workspaceHash = "a".repeat(32);
const metadata = { version: 1 as const, workspaceHash, keyId: "1".repeat(32), state: "paired" as const, relayUrl: "https://relay.example", routeId: "d".repeat(64), device: { name: "My phone", fingerprint: "2".repeat(16) }, expiresAt: null, handoff: null };
const keys = { version: 1 as const, relayUrl: metadata.relayUrl, routeId: metadata.routeId, relayToken: "c".repeat(64), secret: "e".repeat(64) };
function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "mermaide-companion-store-")); roots.push(dataDir);
  const keychain = new Keychain({ backend: memoryBackend() });
  return { dataDir, keychain, store: new CompanionStore({ dataDir, workspaceHash, keychain }) };
}

it("persists pairing credentials only in the keychain and verifies metadata binding after restart", async () => {
  const { store, dataDir, keychain } = fixture();
  await store.save({ metadata, keys, coreToken: "b".repeat(64) });
  const file = join(dataDir, "companion", workspaceHash + ".json"), text = readFileSync(file, "utf8");
  for (const secret of [keys.secret, keys.relayToken, "b".repeat(64)]) expect(text).not.toContain(secret);
  const restarted = new CompanionStore({ dataDir, workspaceHash, keychain });
  expect(await restarted.load()).toEqual({ metadata, keys, coreToken: "b".repeat(64) });
  if (process.platform === "win32") {
    expect(() => verifyWindowsPrivatePath(file, false)).not.toThrow();
    grantWindowsReadToEveryone(file);
    try {
      await expect(restarted.load()).rejects.toThrow(/pairing storage/);
      await expect(restarted.save({ metadata, keys, coreToken: "b".repeat(64) })).rejects.toThrow(/pairing storage/);
      expect(readFileSync(file, "utf8")).toBe(text);
    } finally { revokeWindowsReadFromEveryone(file); }
  }
  writeFileSync(file, JSON.stringify({ ...metadata, keyId: "3".repeat(32) }));
  expect(await restarted.load()).toBeUndefined();
});

it("clears local trust and its keychain credential on revocation", async () => {
  const { store, dataDir, keychain } = fixture();
  await store.save({ metadata, keys, coreToken: "b".repeat(64) }); await store.clear();
  expect(await store.load()).toBeUndefined();
  expect(await keychain.get("companion:" + workspaceHash)).toEqual({ ok: true, value: undefined });
  expect(await new CompanionStore({ dataDir, workspaceHash: "f".repeat(32), keychain }).load()).toBeUndefined();
});

it("refuses metadata from another workspace and leaves no usable pairing after a secret-store failure", async () => {
  const { store, dataDir } = fixture();
  await expect(store.save({ metadata: { ...metadata, workspaceHash: "f".repeat(32) }, keys, coreToken: "b".repeat(64) })).rejects.toThrow(/pairing/i);
  const backend = memoryBackend(); backend.set = async () => { throw new Error("private keychain diagnostic"); };
  const failed = new CompanionStore({ dataDir, workspaceHash, keychain: new Keychain({ backend }) });
  await expect(failed.save({ metadata, keys, coreToken: "b".repeat(64) })).rejects.toThrow(/^Companion pairing storage is unavailable\.$/);
  expect(await failed.load()).toBeUndefined();
});
