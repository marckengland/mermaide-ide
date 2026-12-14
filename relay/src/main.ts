import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { loadPushConfig } from "./config.ts";
import { createPushSender } from "./push.ts";
import { createRelay } from "./server.ts";

export async function runRelay(args: string[], env: NodeJS.ProcessEnv = process.env) {
  const { values } = parseArgs({ args, options: { host: { type: "string", default: "127.0.0.1" }, port: { type: "string", default: "8787" }, help: { type: "boolean", short: "h" } }, strict: true });
  if (values.help) { process.stdout.write("Usage: npm run start --workspace @mermaide/relay -- [--host 127.0.0.1] [--port 8787]\nServe behind HTTPS for remote clients. Push credentials are optional environment/file configuration.\n"); return; }
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !values.host || values.host.length > 253) throw new Error("Invalid relay listener configuration.");
  const config = loadPushConfig(env);
  const app = createRelay(config.apns || config.fcm ? { sendWakeup: createPushSender(config) } : {});
  try {
    const origin = await app.listen({ host: values.host, port });
    process.stdout.write("Relay listening on " + origin + "\n");
    return app;
  } catch { await app.close(); throw new Error("Relay could not listen."); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const app = await runRelay(process.argv.slice(2));
    if (app) {
      const stop = () => { const timeout = setTimeout(() => process.exit(1), 10_000); timeout.unref(); void app.close().then(() => process.exit(0), () => process.exit(1)); };
      process.once("SIGTERM", stop); process.once("SIGINT", stop);
    }
  } catch { process.stderr.write("Relay failed to start. Check listener and push configuration.\n"); process.exitCode = 1; }
}
