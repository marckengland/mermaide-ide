// Tests for the extension's string bundle export (task 3.1, R40.1).
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBundle, extract } from "../l10n-export.mjs";

test("extract finds t() and vscode.l10n.t() messages with string literals, unescaped, and skips other calls", () => {
  const source = `
    t("Saved {0} calls.", rows);
    vscode.l10n.t("Mermaide Chat");
    l10n.t("Say \\"hi\\"");
    format(t(message));
    this.#reject("not a UI string");
    x.t("not ours");
    const at = t("Don't {0}", name);`;
  assert.deepEqual(extract(source), ["Saved {0} calls.", "Mermaide Chat", 'Say "hi"', "Don't {0}"]);
});

test("the bundle maps each message to itself and covers the chat, usage, and settings webviews", () => {
  const bundle = buildBundle();
  for (const message of ["Open in Editor", "Mermaide Chat", "Usage", "Add key"]) assert.equal(bundle[message], message);
  assert.deepEqual(Object.keys(bundle), [...Object.keys(bundle)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
});
