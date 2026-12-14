import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { backendKind, classifyKeychainError, defaultBackend, Keychain, MEMORY_KEYCHAIN_WARNING, osBackend, osKeychainRefusal } from "../src/index.ts";
import { LOCKED, memoryBackend, MISSING } from "./support/memory.ts";

/** A service name of its own, so the test never touches real Mermaide credentials. */
const service = `Mermaide Test ${randomBytes(4).toString("hex")}`;

// These use the real OS store (macOS Keychain, Windows Credential Manager, Secret Service on
// Linux), which can open keychain prompts, so they're skipped unless opted in. Run them by hand
// before a release with `npm run test:os-keychain` (it sets MERMAIDE_TEST_OS_KEYCHAIN=1); CI's
// Linux job runs them against GNOME Keyring.
describe.skipIf(process.env.MERMAIDE_TEST_OS_KEYCHAIN !== "1")("the OS keychain", () => {
  const keychain = new Keychain({ backend: osBackend(service) });
  afterAll(async () => {
    const names = await keychain.names();
    if (names.ok) for (const name of names.value) await keychain.delete(name);
  });

  it("stores, reads, overwrites, lists by name, and deletes", async () => {
    expect(await keychain.get("provider:openai")).toEqual({ ok: true, value: undefined });
    expect(await keychain.set("provider:openai", "sk-test-1")).toEqual({ ok: true, value: undefined });
    expect(await keychain.set("mcp:github:oauth", "gho_test")).toEqual({ ok: true, value: undefined });
    expect(await keychain.set("provider:openai", "sk-test-2")).toEqual({ ok: true, value: undefined });
    expect(await keychain.get("provider:openai")).toEqual({ ok: true, value: "sk-test-2" });
    expect(await keychain.names()).toEqual({ ok: true, value: ["mcp:github:oauth", "provider:openai"] });
    // A second instance sees the same store: nothing lives only in memory.
    expect(await new Keychain({ backend: osBackend(service) }).get("mcp:github:oauth")).toEqual({ ok: true, value: "gho_test" });
    expect(await keychain.delete("provider:openai")).toEqual({ ok: true, value: true });
    expect(await keychain.delete("provider:openai")).toEqual({ ok: true, value: false });
    expect(await keychain.get("provider:openai")).toEqual({ ok: true, value: undefined });
    expect(await keychain.names()).toEqual({ ok: true, value: ["mcp:github:oauth"] });
  });

  it("keeps unicode and long values intact", async () => {
    const value = `ключ-🔑-${"x".repeat(4000)}`;
    await keychain.set("secret:unicode", value);
    expect(await keychain.get("secret:unicode")).toEqual({ ok: true, value });
  });
});

// Backend selection, checked without loading the native module.
describe("choosing the backend", () => {
  it("uses the OS store by default, the way a production Core runs", () => {
    expect(backendKind({})).toBe("os");
    expect(backendKind({ MERMAIDE_KEYCHAIN: "" })).toBe("os");
    expect(backendKind({ MERMAIDE_KEYCHAIN: "os" })).toBe("os");
    expect(osKeychainRefusal({})).toBeUndefined();
    expect(osKeychainRefusal({ NODE_ENV: "production" })).toBeUndefined();
  });

  it("MERMAIDE_KEYCHAIN=memory keeps secrets in the process and warns once", async () => {
    expect(backendKind({ MERMAIDE_KEYCHAIN: "memory" })).toBe("memory");
    const warnings: string[] = [];
    const keychain = new Keychain({ backend: defaultBackend({ env: { MERMAIDE_KEYCHAIN: "memory" }, warn: (message) => warnings.push(message) }) });
    expect(await keychain.set("provider:openai", "sk-memory")).toEqual({ ok: true, value: undefined });
    expect(await keychain.get("provider:openai")).toEqual({ ok: true, value: "sk-memory" });
    expect(await keychain.names()).toEqual({ ok: true, value: ["provider:openai"] });
    expect(warnings).toEqual([MEMORY_KEYCHAIN_WARNING]);
  });

  it("refuses the OS store under a test runner unless MERMAIDE_TEST_OS_KEYCHAIN=1", async () => {
    for (const env of [{ VITEST: "true" }, { NODE_ENV: "test" }, { MERMAIDE_TEST: "1" }]) {
      expect(osKeychainRefusal(env), JSON.stringify(env)).toMatch(/MERMAIDE_TEST_OS_KEYCHAIN=1/);
      // The refusal comes before the native module loads, so nothing reaches the OS store.
      await expect(osBackend(service, { env }).get("provider:openai")).rejects.toThrow(/OS keychain is off under a test runner/);
      expect(await new Keychain({ backend: osBackend(service, { env }) }).get("provider:openai")).toMatchObject({ ok: false, error: { kind: "other" } });
      expect(osKeychainRefusal({ ...env, MERMAIDE_TEST_OS_KEYCHAIN: "1" })).toBeUndefined();
    }
  });
});

describe("Keychain rules", () => {
  it("refuses bad names and values without touching the store", async () => {
    const backend = memoryBackend();
    const keychain = new Keychain({ backend });
    for (const name of ["", "openai", "Provider:x", "provider:", "provider:has space", `provider:${"a".repeat(201)}`]) {
      expect(await keychain.set(name, "v"), name).toMatchObject({ ok: false, error: { kind: "invalid" } });
    }
    expect(await keychain.set("provider:openai", "")).toMatchObject({ ok: false, error: { kind: "invalid" } });
    expect(await keychain.set("provider:openai", "x".repeat(16 * 1024 + 1))).toMatchObject({ ok: false, error: { kind: "invalid" } });
    expect(backend.entries.size).toBe(0);
  });

  it("accepts the names `$env:` references read (env:NAME, underscores included)", async () => {
    const keychain = new Keychain({ backend: memoryBackend() });
    expect(await keychain.set("env:STRIPE_KEY", "v")).toEqual({ ok: true, value: undefined });
    expect(await keychain.get("env:STRIPE_KEY")).toEqual({ ok: true, value: "v" });
  });

  it("a locked or missing store is an error, never a silent fallback", async () => {
    const backend = memoryBackend();
    const keychain = new Keychain({ backend });
    backend.failWith = LOCKED;
    expect(await keychain.set("provider:openai", "sk")).toEqual({ ok: false, error: { kind: "locked", message: LOCKED.message } });
    expect(await keychain.get("provider:openai")).toMatchObject({ ok: false, error: { kind: "locked" } });
    backend.failWith = MISSING;
    expect(await keychain.names()).toMatchObject({ ok: false, error: { kind: "unavailable" } });
    backend.failWith = undefined;
    expect(backend.entries.size).toBe(0);
  });

  it("classifies the keyring crate's error messages", async () => {
    expect(classifyKeychainError(LOCKED).kind).toBe("locked");
    expect(classifyKeychainError(MISSING).kind).toBe("unavailable");
    expect(classifyKeychainError(new Error("Value of 'service' is invalid: cannot be empty")).kind).toBe("invalid");
    expect(classifyKeychainError("boom").kind).toBe("other");
  });

  it("ignores a corrupted name index instead of failing", async () => {
    const backend = memoryBackend();
    backend.entries.set("mermaide-index", "{not json");
    const keychain = new Keychain({ backend });
    expect(await keychain.names()).toEqual({ ok: true, value: [] });
    await keychain.set("provider:x", "v");
    expect(await keychain.names()).toEqual({ ok: true, value: ["provider:x"] });
  });
});
