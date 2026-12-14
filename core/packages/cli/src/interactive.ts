import {connectRemoteCore} from "./remote/client.ts";
import type {RemoteTarget} from "./remote/target.ts";
import type { SessionId } from "@mermaide/protocol";
import { connectCore, type CoreLaunch } from "./connect.ts";
import { TerminalModel } from "./terminal-model.ts";

export async function runInteractive(options: { remote?:RemoteTarget;mode: "chat" | "attach"; workspace: string; dataDir: string; sessionId?: SessionId; launch: CoreLaunch }): Promise<number> {
  const controller = new AbortController();
  let model: TerminalModel | undefined;
  const abort = () => controller.abort();
  process.once("SIGTERM", abort);
  try {
    const attach=(sessionId?:SessionId)=>options.remote?connectRemoteCore(options.remote,{signal:controller.signal,...(sessionId?{sessionId}:{})}):connectCore({workspace:options.workspace,dataDir:options.dataDir,startIfMissing:options.mode==="chat",launch:options.launch,signal:controller.signal,...(sessionId?{sessionId}:{})});
    const core=await attach(options.sessionId);model=new TerminalModel({core,dataDir:options.dataDir,reconnect:sessionId=>attach(sessionId)});
    await model.open(options.sessionId);
    const { runTui } = await import("./tui.ts");
    await runTui(model);
    return 0;
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : "Interactive chat failed.") + "\n");
    return controller.signal.aborted ? 130 : 1;
  } finally { controller.abort(); process.removeListener("SIGTERM", abort); await model?.close(); }
}
