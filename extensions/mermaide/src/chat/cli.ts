import { SessionId } from "@mermaide/protocol";

/** The terminal runs the bundled CLI directly; no shell interpolation or credentials are involved. */
export function cliLaunchPlan(options: { readonly platform: NodeJS.Platform; readonly node: string; readonly entry: readonly string[]; readonly workspace: string; readonly dataDir: string; readonly sessionId: string }) {
  if (options.platform === "win32") throw new Error("Open in CLI is not supported on Windows yet.");
  const sessionId = SessionId.parse(options.sessionId);
  return { name: "Mermaide CLI", shellPath: options.node, shellArgs: [...options.entry, "attach", "--session", sessionId, "--workspace", options.workspace, "--data-dir", options.dataDir], cwd: options.workspace };
}

/** Host-only admission; the webview supplies just a session ID. */
export class CliHandoff {
  constructor(readonly options: Omit<Parameters<typeof cliLaunchPlan>[0], "sessionId"> & { readonly healthy: () => boolean; readonly hasSession: (id: string) => boolean; readonly launch: (plan: ReturnType<typeof cliLaunchPlan>) => void }) {}
  async open(sessionId: string): Promise<import("./store.ts").CallResult> {
    if (!this.options.healthy()) return { ok: false, error: { status: 503, code: "unavailable", message: "The Agent Core is not healthy. Reconnect before opening the session in CLI." } };
    if (!this.options.hasSession(sessionId)) return { ok: false, error: { status: 404, code: "not_found", message: "This session is not available in the workspace." } };
    try { this.options.launch(cliLaunchPlan({ ...this.options, sessionId })); return { ok: true, value: null }; }
    catch (error) { return { ok: false, error: { status: 400, code: "bad_request", message: error instanceof Error ? error.message : "The CLI terminal could not be opened." } }; }
  }
}
