// Test support only: an in-memory SecretBackend that can also act locked or missing, which the
// real OS store can't be made to do on demand. (src's memoryBackend, which MERMAIDE_KEYCHAIN=memory
// selects, can't.)
import type { SecretBackend } from "../../src/index.ts";

export function memoryBackend(): SecretBackend & { readonly entries: Map<string, string>; failWith: Error | undefined } {
  const entries = new Map<string, string>();
  const backend = {
    entries,
    failWith: undefined as Error | undefined,
    async get(account: string) {
      if (backend.failWith) throw backend.failWith;
      return entries.get(account);
    },
    async set(account: string, value: string) {
      if (backend.failWith) throw backend.failWith;
      entries.set(account, value);
    },
    async delete(account: string) {
      if (backend.failWith) throw backend.failWith;
      return entries.delete(account);
    },
  };
  return backend;
}

/** The messages the `keyring` crate produces for a locked store and a missing one. */
export const LOCKED = new Error("Couldn't access platform secure storage: User interaction is not allowed.");
export const MISSING = new Error("Platform secure storage failure: The name org.freedesktop.secrets was not provided by any .service files");
