import { Parser, Language } from "../../node_modules/web-tree-sitter/web-tree-sitter.cjs";
import { readFileSync } from "node:fs";
import { initShellParser, analyzeShell, locateWasm } from "../../core/packages/policy/src/shell.ts";
import { fixture, shell } from "../../core/packages/policy/test/support.ts";
await initShellParser();
await Parser.init({ wasmBinary: readFileSync(locateWasm("web-tree-sitter.wasm")) });
const p = new Parser(); p.setLanguage(await Language.load(readFileSync(locateWasm("tree-sitter-bash.wasm"))));
const { engine } = await fixture({ user: { version: 1, defaults: { shell: "allow", write: "allow" }, rules: [{ kind: "shell", pattern: "danger_cmd*", decision: "deny" }] } });
for (const c of process.argv.slice(2)) {
  const t = p.parse(c)!;
  const a = analyzeShell(c);
  console.log(JSON.stringify(c), "=>", shell(engine, c).decision, "| cmds:", a.commands.map((x) => `${x.origin}:${x.effective.join(" ")}`).join(" ; "), "| asks:", a.asks.map((x) => x.reason).join(","));
  console.log("   ", t.rootNode.toString());
}
