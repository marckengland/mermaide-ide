import { withDataMaintenance } from "../../src/lifecycle/maintenance.ts";
import { claimWorkspace } from "../../../cli/src/runfile.ts";
const [mode, dataDir, workspace] = process.argv.slice(2);
if (mode === "claim") {
  const result = claimWorkspace({ dataDir, workspace });
  process.stdout.write(result.ok ? "owned\n" : "blocked\n");
  if (result.ok) setInterval(() => {}, 1000);
} else {
  await withDataMaintenance({ dataDir, configDir: dataDir }, async () => {
    process.stdout.write("held\n");
    await new Promise(() => { setInterval(() => {}, 1000); });
  });
}
