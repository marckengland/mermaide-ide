import assert from "node:assert/strict";
import { test } from "node:test";
import { extract } from "../l10n-export.mjs";
test("extracts single-quoted and static template messages while ignoring comments and dynamic templates", () => {
  assert.deepEqual(extract("// t(\"not UI\")\nt('Auto routing: {0}', value);\nvscode.l10n.t(`Static text`);\nt(`Dynamic ${value}`);\nx.t('foreign');"), ["Auto routing: {0}", "Static text"]);
});
