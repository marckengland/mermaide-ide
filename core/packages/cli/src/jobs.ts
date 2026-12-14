import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { connectCore } from "./connect.ts";
export interface JobsArgs { action: "list" | "pause" | "resume" | "cancel"; id?: string; workspace?: string; dataDir?: string; json: boolean }
/** Queue inspection never starts a Core or dispatches work implicitly. */
export async function runJobs(args: JobsArgs, defaults: { workspace: string; dataDir: string }): Promise<number> {
  let core: Awaited<ReturnType<typeof connectCore>> | undefined;
  try {
    core = await connectCore({ workspace: realpathSync(resolve(args.workspace ?? defaults.workspace)), dataDir: resolve(args.dataDir ?? defaults.dataDir), startIfMissing: false });
    const reply = args.action === "list" ? await core.client.call("listJobs", {})
      : args.action === "cancel" ? await core.client.call("cancelJob", { params: { id: args.id! } })
      : await core.client.call("putJobControl", { body: { paused: args.action === "pause" } });
    if (!reply.ok) throw new Error("Queue request failed.");
    process.stdout.write(JSON.stringify(reply.value, null, args.json ? undefined : 2) + "\n");
    return 0;
  } catch { process.stderr.write("Durable work is unavailable. Start or attach the workspace Core first.\n"); return 2; }
  finally { await core?.close(); }
}
