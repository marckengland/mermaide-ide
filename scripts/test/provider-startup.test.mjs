// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { memoryBackend } from "../../core/packages/keychain/test/support/memory.ts";

test("Core loads a vendor adapter only when a configured client needs it", async (t) => {
  const adapters = new Set();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (/^@ai-sdk\/(?:amazon-bedrock|anthropic|azure|google|openai|openai-compatible)$/.test(specifier))
        adapters.add(specifier);
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { ProviderFactory } = await import("@mermaide/providers");
  const { Catalog } = await import("@mermaide/catalog");
  const { Keychain } = await import("@mermaide/keychain");
  const catalog = new Catalog({ bundled: { version: 1, providers: {
    ollama: { sdk: "ollama", local: true, api: "http://127.0.0.1:11434/v1" },
    anthropic: { sdk: "anthropic", env: ["TEST_MISSING"] },
  }, models: { "ollama/model": {}, "anthropic/model": {} } } });
  const factory = new ProviderFactory({ catalog, keychain: new Keychain({ backend: memoryBackend() }), env: {} });
  assert.equal((await factory.client("anthropic/model")).error.kind, "no_credentials");
  assert.deepEqual([...adapters], []);
  assert.equal((await factory.client("ollama/model")).ok, true);
  assert.deepEqual([...adapters], ["@ai-sdk/openai-compatible"]);
});
