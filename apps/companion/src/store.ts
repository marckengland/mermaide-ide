import { PhoneCredential, type PhoneStore } from "@mermaide/companion";

interface SecretStorePort {
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: number;
  getItemAsync(key: string, options: { keychainService: string; keychainAccessible: number }): Promise<string | null>;
  setItemAsync(key: string, value: string, options: { keychainService: string; keychainAccessible: number }): Promise<void>;
  deleteItemAsync(key: string, options: { keychainService: string; keychainAccessible: number }): Promise<void>;
}
/** SecureStore only. No history, plaintext preferences file, backup, or OS error text. */
export function createPhoneStore(native: SecretStorePort): PhoneStore {
  const key = "mermaide.companion.v1", options = { keychainService: "org.mermaide.companion.pairing.v1", keychainAccessible: native.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
  const failure = () => new Error("Phone pairing storage is unavailable.");
  return {
    async load() { try { const value = await native.getItemAsync(key, options); if (value === null) return null; if (value.length > 2048) throw failure(); return PhoneCredential.parse(JSON.parse(value)); } catch { throw failure(); } },
    async save(value) { try { const serialized = JSON.stringify(PhoneCredential.parse(value)); if (new TextEncoder().encode(serialized).byteLength > 2048) throw failure(); await native.setItemAsync(key, serialized, options); } catch { throw failure(); } },
    async clear() { try { await native.deleteItemAsync(key, options); } catch { throw failure(); } },
  };
}
