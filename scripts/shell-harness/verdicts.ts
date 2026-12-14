import { readFileSync } from "node:fs";
import { fixture, shell } from "../../core/packages/policy/test/support.ts";
const cases: string[] = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8"));
const deny = [{ kind: "shell", pattern: "danger_cmd*", decision: "deny" }];
const a = await fixture({ user: { version: 1, defaults: { shell: "allow", write: "allow" }, rules: deny } });
const b = await fixture({ user: { version: 1, defaults: { shell: "ask", write: "allow" }, rules: [{ kind: "shell", pattern: "echo *", decision: "allow" }, { kind: "shell", pattern: "cat *", decision: "allow" }] } });
for (const c of cases) console.log(shell(a.engine, c).decision.padEnd(6), shell(b.engine, c.replaceAll("danger_cmd", "curl")).decision.padEnd(6), JSON.stringify(c));
