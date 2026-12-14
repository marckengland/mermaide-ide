import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { manifestMessages, validateTranslation } from "../l10n-export.mjs";

test("community bundles preserve placeholders and reject unknown keys, unsafe names and malformed values", () => {
  const base = { "Saved {0} of {1}": "Saved {0} of {1}", Hello: "Hello" };
  assert.deepEqual(validateTranslation(base, { "Saved {0} of {1}": "{1} のうち {0} を保存", Hello: "こんにちは" }), []);
  for (const bad of [{ Hello: 1 }, { "Saved {0} of {1}": "Saved {0}" }, { Surprise: "Surprise" }, JSON.parse('{"__proto__":"polluted"}')]) assert.ok(validateTranslation(base, bad).length);
  assert.deepEqual(validateTranslation(base, { Hello: "Bonjour" }), []);
});
test("manifest UI fields resolve from package.nls while commands and setting IDs remain literal", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../extensions/mermaide/package.json", import.meta.url), "utf8"));
  const english = JSON.parse(readFileSync(new URL("../../extensions/mermaide/package.nls.json", import.meta.url), "utf8"));
  const messages = manifestMessages(manifest);
  assert.ok(messages.length > 100);
  for (const { path, value } of messages) {
    assert.match(value, /^%[^%]+%$/, path);
    assert.equal(typeof english[value.slice(1, -1)], "string", path);
  }
  assert.ok(manifest.contributes.commands.some(item => item.command === "mermaide.localModels.open"));
  assert.ok(manifest.contributes.configuration.properties["mermaide.core.path"]);
});
