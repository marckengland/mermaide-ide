import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { err, ok, type Result } from "@mermaide/protocol";

/**
 * Why a keychain operation failed.
 * - `locked`: the OS store refused access (a locked macOS keychain, a locked Secret Service
 *   collection, a denied prompt). The user has to unlock it; nothing is written anywhere else.
 * - `unavailable`: there's no OS store (for example no Secret Service on a headless Linux).
 * - `invalid`: the name or value was refused.
 * - `other`: anything else the OS reported.
 */
export type KeychainErrorKind = "locked" | "unavailable" | "invalid" | "other";

export interface KeychainError {
  readonly kind: KeychainErrorKind;
  readonly message: string;
}

/**
 * The OS secret store, reduced to what Mermaide uses. `account` is the secret's name.
 * Asynchronous on purpose: on macOS a read can open an "allow access" prompt, and a
 * synchronous call would freeze the whole Core until the user answers it.
 */
export interface SecretBackend {
  get(account: string): Promise<string | undefined>;
  set(account: string, value: string): Promise<void>;
  delete(account: string): Promise<boolean>;
}

/** How long an OS prompt (for example macOS's "allow access") may wait for the user. */
export const PROMPT_TIMEOUT_MS = 120_000;

/** Service name the secrets are stored under (the "Where" in macOS Keychain Access). */
export const DEFAULT_SERVICE = "Mermaide";

/**
 * The real OS store through @napi-rs/keyring: macOS Keychain, Windows Credential Manager, and
 * Secret Service (GNOME Keyring, KWallet) on Linux. Loaded on first use, so a Core that never
 * touches secrets never loads the native module.
 */
interface AsyncEntry {
  getPassword(signal?: AbortSignal): Promise<string | undefined>;
  setPassword(value: string, signal?: AbortSignal): Promise<void>;
  deleteCredential(signal?: AbortSignal): Promise<boolean>;
}

/** Which backend a Keychain with no explicit backend uses. */
export type BackendKind = "os" | "memory";

/**
 * `MERMAIDE_KEYCHAIN=memory` selects an in-process store (for tests and throwaway Cores);
 * anything else, including no value, selects the OS store. The extension never sets it, so a
 * production Core always uses the OS store.
 */
export function backendKind(env: NodeJS.ProcessEnv): BackendKind {
  return env.MERMAIDE_KEYCHAIN === "memory" ? "memory" : "os";
}

/** The process runs under a test runner: vitest sets `VITEST`, and the repo's test helpers set `MERMAIDE_TEST=1`. */
export function underTestRunner(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.VITEST) || env.NODE_ENV === "test" || env.MERMAIDE_TEST === "1";
}

/**
 * Why the OS store may not be loaded here, or undefined when it may. Under a test runner it's
 * refused unless `MERMAIDE_TEST_OS_KEYCHAIN=1` opts in, so no test run opens a keychain prompt
 * or writes to the developer's real keychain by accident.
 */
export function osKeychainRefusal(env: NodeJS.ProcessEnv): string | undefined {
  if (!underTestRunner(env) || env.MERMAIDE_TEST_OS_KEYCHAIN === "1") return undefined;
  return "The OS keychain is off under a test runner (VITEST, NODE_ENV=test, or MERMAIDE_TEST=1 is set). Use MERMAIDE_KEYCHAIN=memory or a memory backend, or set MERMAIDE_TEST_OS_KEYCHAIN=1 to test against the real OS store.";
}

/**
 * `MERMAIDE_KEYCHAIN_PROBE=<file>` appends a line to the file each time a process tries to load
 * the OS store, refused or not. For checking that a test run never reached it.
 */
function probe(env: NodeJS.ProcessEnv, outcome: "load" | "refused", service: string): void {
  const file = env.MERMAIDE_KEYCHAIN_PROBE;
  if (file) appendFileSync(file, `${outcome} pid=${process.pid} service=${JSON.stringify(service)}\n`);
}

export function osBackend(service: string = DEFAULT_SERVICE, options: { readonly timeoutMs?: number; readonly env?: NodeJS.ProcessEnv } = {}): SecretBackend {
  let entryClass: (new (service: string, account: string) => AsyncEntry) | undefined;
  const timeoutMs = options.timeoutMs ?? PROMPT_TIMEOUT_MS;
  const env = options.env ?? process.env;
  const entry = (account: string): AsyncEntry => {
    if (!entryClass) {
      const refusal = osKeychainRefusal(env);
      probe(env, refusal ? "refused" : "load", service);
      if (refusal) throw new Error(refusal);
      // A CommonJS native module; the Core bundle keeps it external.
      const keyring: { AsyncEntry: NonNullable<typeof entryClass> } = createRequire(import.meta.url)("@napi-rs/keyring");
      entryClass = keyring.AsyncEntry;
    }
    return new entryClass(service, account);
  };
  const signal = () => AbortSignal.timeout(timeoutMs);
  return {
    get: async (account) => (await entry(account).getPassword(signal())) ?? undefined,
    set: (account, value) => entry(account).setPassword(value, signal()),
    delete: (account) => entry(account).deleteCredential(signal()),
  };
}

/** An in-process store that's gone when the process exits. Only `MERMAIDE_KEYCHAIN=memory` selects it. */
export function memoryBackend(): SecretBackend {
  const entries = new Map<string, string>();
  return {
    get: async (account) => entries.get(account),
    set: async (account, value) => void entries.set(account, value),
    delete: async (account) => entries.delete(account),
  };
}

export const MEMORY_KEYCHAIN_WARNING = "MERMAIDE_KEYCHAIN=memory: secrets are kept in memory for this process only, not in the OS keychain";

/** The backend `backendKind` picks for this environment. The memory one warns once, through `warn`. */
export function defaultBackend(options: { readonly env?: NodeJS.ProcessEnv; readonly warn?: (message: string) => void } = {}): SecretBackend {
  const env = options.env ?? process.env;
  const kind = backendKind(env);
  switch (kind) {
    case "os":
      return osBackend(DEFAULT_SERVICE, { env });
    case "memory":
      (options.warn ?? ((message) => process.emitWarning(message)))(MEMORY_KEYCHAIN_WARNING);
      return memoryBackend();
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

/**
 * Map errors from the `keyring` crate (as surfaced by @napi-rs/keyring) onto our kinds. The
 * crate's messages are stable: NoStorageAccess reads "Couldn't access platform secure storage",
 * PlatformFailure reads "Platform secure storage failure", and Invalid reads "... is invalid".
 */
export function classifyKeychainError(error: unknown): KeychainError {
  const message = error instanceof Error ? error.message : String(error);
  if (/couldn't access platform secure storage|interaction (is )?not allowed|user (canceled|cancelled)|locked|abort|timed? ?out/i.test(message)) return { kind: "locked", message };
  if (/platform secure storage failure|no such (interface|service)|org\.freedesktop|dbus|not provided by any \.service/i.test(message)) return { kind: "unavailable", message };
  if (/is invalid|too long/i.test(message)) return { kind: "invalid", message };
  return { kind: "other", message };
}

/**
 * Secret names are `<kind>:<id>`, for example `provider:openai`, `mcp:github:oauth`, or
 * `env:STRIPE_KEY` (a `$env:` reference's value). They aren't secret, and they show up in
 * Keychain Access, so keep them readable.
 */
export const SECRET_NAME = /^[a-z][a-z0-9-]{0,31}:[\w.@:/-]{1,200}$/;
export const MAX_SECRET_BYTES = 16 * 1024;

/** An account name no valid secret name can collide with (it has no `:`). */
const INDEX_ACCOUNT = "mermaide-index";

/**
 * Credentials for providers and MCP OAuth tokens (R12.2, R6.4). Values go to the OS store and
 * nowhere else: never to disk, logs, or API responses, and they're not cached in memory.
 * If the store is locked or missing, calls fail; there is no plaintext fallback.
 *
 * The OS stores can't list entries without reading every value, so the Keychain keeps a list
 * of names in one more entry.
 */
export class Keychain {
  readonly #backend: SecretBackend;

  /** With no `backend`, `defaultBackend` picks one from the environment; `warn` reports the memory store. */
  constructor(options: { readonly backend?: SecretBackend; readonly warn?: (message: string) => void } = {}) {
    this.#backend = options.backend ?? defaultBackend(options.warn ? { warn: options.warn } : {});
  }

  get(name: string): Promise<Result<string | undefined, KeychainError>> {
    const invalid = this.#checkName(name);
    if (invalid) return Promise.resolve(err(invalid));
    return this.#run(() => this.#backend.get(name));
  }

  set(name: string, value: string): Promise<Result<void, KeychainError>> {
    const invalid = this.#checkName(name) ?? this.#checkValue(value);
    if (invalid) return Promise.resolve(err(invalid));
    return this.#run(async () => {
      await this.#backend.set(name, value);
      const names = await this.#readIndex();
      if (!names.includes(name)) await this.#writeIndex([...names, name]);
    });
  }

  /** Returns whether a secret was there. */
  delete(name: string): Promise<Result<boolean, KeychainError>> {
    const invalid = this.#checkName(name);
    if (invalid) return Promise.resolve(err(invalid));
    return this.#run(async () => {
      const existed = await this.#backend.delete(name);
      const names = await this.#readIndex();
      if (names.includes(name)) await this.#writeIndex(names.filter((candidate) => candidate !== name));
      return existed;
    });
  }

  /** Names of stored secrets, sorted. Values are never read. */
  names(): Promise<Result<string[], KeychainError>> {
    return this.#run(async () => [...(await this.#readIndex())].sort());
  }

  async #readIndex(): Promise<string[]> {
    const raw = await this.#backend.get(INDEX_ACCOUNT);
    if (raw === undefined) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === "string" && SECRET_NAME.test(name)) : [];
    } catch {
      return [];
    }
  }

  async #writeIndex(names: readonly string[]): Promise<void> {
    if (names.length === 0) await this.#backend.delete(INDEX_ACCOUNT);
    else await this.#backend.set(INDEX_ACCOUNT, JSON.stringify(names));
  }

  #checkName(name: string): KeychainError | undefined {
    return SECRET_NAME.test(name) ? undefined : { kind: "invalid", message: `"${name.slice(0, 80)}" isn't a valid secret name (expected kind:id, for example provider:openai)` };
  }

  #checkValue(value: string): KeychainError | undefined {
    if (value.length === 0) return { kind: "invalid", message: "A secret can't be empty" };
    if (new TextEncoder().encode(value).length > MAX_SECRET_BYTES) return { kind: "invalid", message: `A secret can't be longer than ${MAX_SECRET_BYTES} bytes` };
    return undefined;
  }

  async #run<T>(operation: () => Promise<T>): Promise<Result<T, KeychainError>> {
    try {
      return ok(await operation());
    } catch (error) {
      return err(classifyKeychainError(error));
    }
  }
}
