import { openBudgetStore } from "../../src/budgets.ts";

const [path, id, at] = process.argv.slice(2);
const store = openBudgetStore(path);
const result = store.reserve({ id, workspaceHash: "workspace", sessionId: id, specId: null, role: "backend", model: "fake/model", atMs: Number(at), projectedUsd: 0.1, reservedUsd: 0.2 });
if (!result.admitted) throw new Error("Fixture dispatch was not admitted");
store.dispatched(id);
process.stdout.write("dispatched\n");
setInterval(() => {}, 1000);
