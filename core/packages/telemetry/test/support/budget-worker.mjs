import { openBudgetStore } from "../../src/budgets.ts";

const [path, id, at] = process.argv.slice(2);
const store = openBudgetStore(path);
process.stdout.write("ready\n");
for await (const _chunk of process.stdin) {
  const result = store.reserve({ id, workspaceHash: "workspace", sessionId: id, specId: null, role: "backend", model: "fake/model", atMs: Number(at), projectedUsd: 0.2, reservedUsd: 0.2 });
  process.stdout.write(String(result.admitted) + "\n");
  break;
}
store.close();
