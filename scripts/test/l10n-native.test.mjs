import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
function loader() {
  const patch = readFileSync(new URL("../../build/patches/20-builtin-localization.patch", import.meta.url), "utf8");
  const section = patch.split("+++ b/src/vs/workbench/api/common/mermaideLocalization.ts\n")[1];
  assert.ok(section, "the production patch must ship its real localization loader");
  const source = section.split("\n").filter(line => line.startsWith("+") && !line.startsWith("+++")).map(line => line.slice(1)).join("\n");
  const exports = {};
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports });
  return exports.loadMermaideMessages;
}
test("built-in localization prefers a language pack then embedded regional/base bundles", async () => {
  const load = loader(), seen = [];
  const result = await load("pt-br", async locale => { seen.push('pack:' + locale); return undefined; }, async locale => { seen.push('embedded:' + locale); return locale === 'pt' ? { uri: 'pt-uri', text: '{"Open":"Abrir"}' } : undefined; });
  assert.equal(result.contents.Open, "Abrir"); assert.equal(result.uri, "pt-uri"); assert.deepEqual(seen, ['pack:pt-br', 'embedded:pt-br', 'pack:pt', 'embedded:pt']);
  const pack = await load("de", async () => ({ uri: 'pack', text: '{"contents":{"bundle":{"Open":"Öffnen"}}}' }), async () => { throw new Error('must prefer pack'); });
  assert.equal(pack.contents.Open, "Öffnen"); assert.equal(pack.uri, "pack");
});
test("malformed translations fall back and invalid placeholders never replace English", async () => {
  const load = loader();
  const result = await load("fr", async () => undefined, async () => ({ uri: 'fr', text: '{"Saved {0}":"Enregistré","Open":"Ouvrir","<tag>":"</script><script>bad()</script>"}' }));
  assert.equal(result.contents['Saved {0}'], undefined); assert.equal(result.contents.Open, "Ouvrir"); assert.equal(result.contents['<tag>'], '</script><script>bad()</script>');
  assert.equal(await load("fr", async () => { throw Error('missing'); }, async () => ({ uri: 'broken', text: '{' })), undefined);
});
