/** Trusted maintainer/CI entry point. Agent Core callers must supply their own network ports. */
import { resolveTxt } from "node:dns/promises";
import { registryCommand } from "../../core/packages/cli/src/registry/command.ts";

registryCommand(process.argv.slice(2), { fetch, lookup: resolveTxt }).then(result => {
  console.log(JSON.stringify(result));
  if ("status" in result && ["blocked", "pages-configuration-required"].includes(String(result.status))) process.exitCode = 1;
}).catch(() => {
  console.error("Registry operation failed. No successful release is established; inspect inputs, authorization and retained remote state before retrying.");
  process.exitCode = 1;
});
