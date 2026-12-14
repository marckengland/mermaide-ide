import { expect, it } from "vitest";
import { createPhoneStore } from "../src/store.ts";

const credential = { version: 1 as const, keys: { version: 1 as const, relayUrl: "https://relay.example", routeId: "a".repeat(64), relayToken: "b".repeat(64), secret: "c".repeat(64) }, bootstrap: false, expiresAt: null };
it("uses a private device-only keychain namespace and removes only its own credential", async () => {
  const writes: unknown[] = [], removals: unknown[] = []; let stored: string | null = null;
  const native = { WHEN_UNLOCKED_THIS_DEVICE_ONLY: 17, getItemAsync: async () => stored, setItemAsync: async (...args: [string, string, unknown]) => { stored = args[1]; writes.push(args); }, deleteItemAsync: async (...args: [string, unknown]) => { stored = null; removals.push(args); } };
  const store = createPhoneStore(native); expect(await store.load()).toBeNull();
  await store.save(credential); expect(await store.load()).toEqual(credential);
  expect(writes).toEqual([["mermaide.companion.v1", JSON.stringify(credential), { keychainService: "org.mermaide.companion.pairing.v1", keychainAccessible: 17 }]]);
  await store.clear(); expect(await store.load()).toBeNull();
  expect(removals).toEqual([["mermaide.companion.v1", { keychainService: "org.mermaide.companion.pairing.v1", keychainAccessible: 17 }]]);
});

it("rejects corrupt or oversized credential data and preserves native storage failures as failures", async () => {
  let writes = 0, saved = "not JSON";
  const native = { WHEN_UNLOCKED_THIS_DEVICE_ONLY: 17, getItemAsync: async () => saved, setItemAsync: async () => { writes++; throw new Error("Native fixture failed"); }, deleteItemAsync: async () => { throw new Error("Native fixture failed"); } };
  const store = createPhoneStore(native);
  await expect(store.load()).rejects.toThrow(/storage/i); saved = "x".repeat(8193); await expect(store.load()).rejects.toThrow(/storage/i);
  await expect(store.save(credential)).rejects.toThrow(/storage/i); await expect(store.clear()).rejects.toThrow(/storage/i);
  await expect(store.save({ ...credential, keys: { ...credential.keys, relayUrl: "https://" + "x".repeat(2000) } })).rejects.toThrow(/storage/i);
  expect(writes).toBe(1);
});
