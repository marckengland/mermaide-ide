import { ProviderFailure, type ModelClient, type ModelRequest } from "@mermaide/engine";

/** Bound a live case independently of Core's normal recovery ladder. */
export function liveCaseClient(options: {
  client: ModelClient;
  toolCase: boolean;
  beforeDispatch(request: ModelRequest): void;
  completedEcho(request: ModelRequest, providerCallId: string): boolean;
}): ModelClient {
  let calls = 0;
  let continuation: { turnId: string; callId: string } | undefined;
  return { async *stream(request, signal) {
    if (calls >= (options.toolCase ? 2 : 1) || calls > 0 && (!continuation || continuation.turnId !== request.turnId || !options.completedEcho(request, continuation.callId))) {
      throw new ProviderFailure({ class: "invalid_request", retryable: false, message: "Live case permits no retry; continuation requires a successful echo receipt." });
    }
    continuation = undefined;
    const bounded = { ...request, maxOutputTokens: 2048 };
    options.beforeDispatch(bounded); calls++;
    let failed = false;
    const tools: { callId: string; name: string; args: unknown }[] = [];
    for await (const event of options.client.stream(bounded, AbortSignal.any([signal, AbortSignal.timeout(90000)]))) {
      if (event.type === "error") { failed = true; continuation = undefined; }
      if (event.type === "tool-call") tools.push(event);
      if (event.type === "finish") {
        failed ||= event.reason === "max-tokens";
        const echo = tools[0];
        if (calls === 1 && !failed && tools.length === 1 && echo?.name === "echo" && echo.args !== null && typeof echo.args === "object" && Object.keys(echo.args).length === 1 && "text" in echo.args && echo.args.text === "ping") {
          continuation = { turnId: request.turnId, callId: echo.callId };
        }
      }
      yield event;
    }
  } };
}
