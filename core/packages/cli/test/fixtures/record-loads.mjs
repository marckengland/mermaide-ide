// Preload for the workspace-lock test (task 1.6): appends the URL of every module the process
// loads to the file in MERMAIDE_TEST_LOADS, one per line. Use with: node --import ./record-loads.mjs …
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";

const file = process.env.MERMAIDE_TEST_LOADS;
if (file) {
  registerHooks({
    load(url, context, nextLoad) {
      appendFileSync(file, `${url}\n`);
      return nextLoad(url, context);
    },
  });
}
