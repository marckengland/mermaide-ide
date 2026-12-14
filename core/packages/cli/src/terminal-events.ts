import { EventEnvelope } from "@mermaide/protocol";
import type { ConnectedCore } from "./connect.ts";
import { coreRequest } from "./core-http.ts";

/** Bounded SSE consumer. Durable session APIs recover state after replay gaps. */
export async function terminalEvents(input: { core: ConnectedCore; signal: AbortSignal; lastEventId?: string; onEvent: (event: EventEnvelope) => void; onReset: () => void; onConnected: () => void; onId: (id: string) => void }): Promise<void> {
  const response = await coreRequest({ port: input.core.transport?.port??input.core.run.port,...(input.core.transport?{hostPort:input.core.transport.hostPort}:{}), token: input.core.token, path: "/v1/event", signal: AbortSignal.any([input.signal, input.core.signal]), accept: "text/event-stream", ...(input.lastEventId ? { lastEventId: input.lastEventId } : {}) });
  if (response.statusCode !== 200) { response.destroy(); throw new Error("Core event stream is unavailable."); }
  input.onConnected(); const decoder = new TextDecoder(); let buffer = "";
  for await (const bytes of response) {
    buffer = (buffer + decoder.decode(bytes, { stream: true })).replace(/\r\n/g, "\n");
    if (buffer.length > 2 * 1024 * 1024) throw new Error("The Core event frame exceeds its limit.");
    for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
      const block = buffer.slice(0, end); buffer = buffer.slice(end + 2); let event = "message", id: string | undefined; const data: string[] = [];
      for (const line of block.split("\n")) { const separator = line.indexOf(":"); if (separator < 0) continue; const field = line.slice(0, separator), value = line.slice(separator + 1).replace(/^ /, ""); if (field === "event") event = value; else if (field === "id") id = value; else if (field === "data") data.push(value); }
      if (id && id.length < 200) input.onId(id);
      if (event === "server.connected") continue;
      if (event === "server.reset") { input.onReset(); continue; }
      if (!data.length) continue;
      let parsed; try { parsed = EventEnvelope.safeParse(JSON.parse(data.join("\n"))); } catch { throw new Error("The Core event frame is invalid."); }
      if (!parsed.success) throw new Error("The Core event schema is incompatible."); input.onEvent(parsed.data);
    }
  }
}
