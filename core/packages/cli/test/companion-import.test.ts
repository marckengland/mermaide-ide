import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Keychain, memoryBackend } from "@mermaide/keychain";
import { exportData, importData, inspectArchive, restoreDataBackup } from "@mermaide/storage";
import { omission, validateManagedArchivePath } from "../../storage/src/lifecycle/archive-format.ts";
import { CompanionStore } from "../src/companion-store.ts";

it("omits machine pairing state from exports and invalidates existing pairing on import with exact undo", async () => {
  const root = mkdtempSync(join(tmpdir(), "mermaide-companion-import-"));
  try {
    const roots = (name: string) => { const configDir = join(root, name), dataDir = join(configDir, "data"); mkdirSync(dataDir, { recursive: true }); writeFileSync(join(configDir, "models.yaml"), "version: 1\n"); return { configDir, dataDir }; };
    const source = roots("source"), target = roots("target"), workspaceHash = "a".repeat(32);
    const keys = { version: 1 as const, relayUrl: "https://relay.example", routeId: "b".repeat(64), relayToken: "c".repeat(64), secret: "d".repeat(64) };
    const value = { keys, coreToken: "e".repeat(64), push: { platform: "apns" as const, token: "f".repeat(64) }, metadata: { version: 1 as const, workspaceHash, keyId: "1".repeat(32), state: "paired" as const, relayUrl: keys.relayUrl, routeId: keys.routeId, device: { name: "Phone", fingerprint: "2".repeat(16) }, expiresAt: null, handoff: null } };
    const store = (dataDir: string) => new CompanionStore({ dataDir, workspaceHash, keychain: new Keychain({ backend: memoryBackend() }) });
    const sourceStore = store(source.dataDir), targetStore = store(target.dataDir); await sourceStore.save(value); await targetStore.save(value);
    const path = join(target.dataDir, "companion", workspaceHash + ".json"), before = readFileSync(path);
    const archive = join(root, "saved.backup"), receipt = await exportData(source, archive), inspected = await inspectArchive(archive);
    expect(inspected.files.some(file => file.root === "data" && file.path.startsWith("companion/"))).toBe(false);
    const result = await importData(target, archive, { approvalHash: receipt.manifestSha256, overwrite: true });
    expect(await targetStore.load()).toBeUndefined();
    expect(await sourceStore.load()).toEqual(value);
    await restoreDataBackup(target, result.recoveryId);
    expect(readFileSync(path)).toEqual(before); expect(await targetStore.load()).toEqual(value);
    renameSync(join(target.dataDir, "companion"), join(target.dataDir, "Companion"));
    const alias = join(target.dataDir, "Companion", workspaceHash + ".json"); expect(existsSync(alias)).toBe(true);
    await importData(target, archive, { approvalHash: receipt.manifestSha256, overwrite: true });
    expect(existsSync(alias)).toBe(false);
    expect(omission("data", "Companion/credential.json")).toBeTruthy();
    expect(() => validateManagedArchivePath("data", "Companion/credential.json")).toThrow(/alias/i);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
