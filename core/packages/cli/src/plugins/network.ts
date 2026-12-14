import { Egress, startEgressProxy } from "@mermaide/egress";
import { z } from "zod";
import type { ToolContext } from "@mermaide/engine";
import type { PluginCapabilities } from "./capabilities.ts";
import type { PluginBroker } from "./host.ts";
const FetchRequest = z.object({ url: z.string().max(8192), method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]).default("GET"), headers: z.record(z.string().max(200), z.string().max(8192)).default({}), body: z.string().max(256 * 1024).optional() }).strict();
export interface PluginResponse { readonly status: number; readonly headers: [string, string][]; readonly body: string; }
/** Only Core opens sockets. Each redirect gets a fresh proxy admission and dispatcher. */
export async function pluginFetch(value: unknown, input: { egress: Egress; caps: PluginCapabilities; broker: PluginBroker; context: ToolContext }): Promise<PluginResponse> {
  const request = FetchRequest.parse(value); if (Object.keys(request.headers).length > 64) throw Error("Plugin header limit exceeded.");
  let url = new URL(request.url), method = request.method, body = request.body, headers = { ...request.headers };
  for (let hop = 0; hop < 6; hop++) {
    input.context.signal.throwIfAborted();
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash) throw Error("Invalid plugin destination.");
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80)); input.caps.assertNetwork(url.hostname, port);
    const proxy = await startEgressProxy({ egress: input.egress, allow: input.caps.manifest.capabilities.network ?? [], purpose: "sandbox:plugin", sessionId: input.context.sessionId, listen: { port: 0 }, permit: async destination => { if (input.context.signal.aborted) return null; input.caps.assertNetwork(destination.host, destination.port); return await input.broker.network(destination.host, destination.port, input.context, input.caps) && !input.context.signal.aborted ? input.context.signal : null; } });
    const proxyUrl = `http://127.0.0.1:${proxy.port}`;
    // A nonmatching noProxy value prevents inherited NO_PROXY from bypassing this proxy.
    const transport = new Egress({ auditLog: input.egress.auditLog, proxy: { httpProxy: proxyUrl, httpsProxy: proxyUrl, noProxy: "__mermaide_no_proxy_bypass__" } });
    try {
      const response = await transport.fetch(url, { purpose: "sandbox:plugin", sessionId: input.context.sessionId, method, headers, redirect: "manual", signal: input.context.signal, ...(body === undefined ? {} : { body }) });
      if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.get("location")) {
        const next = new URL(response.headers.get("location")!, url); await response.body?.cancel();
        if (next.origin !== url.origin) headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !["authorization", "cookie", "proxy-authorization", "host"].includes(name.toLowerCase())));
        if (response.status === 303 && method !== "HEAD" || (response.status === 301 || response.status === 302) && method === "POST") { method = "GET"; body = undefined; headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !["content-length", "content-type", "content-encoding"].includes(name.toLowerCase()))); }
        url = next; continue;
      }
      const reader = response.body?.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
      try { if (reader) for (;;) { const result = await reader.read(); if (result.done) break; bytes += result.value.byteLength; if (bytes > 512 * 1024) throw Error("Plugin response limit exceeded."); chunks.push(result.value); } }
      finally { await reader?.cancel().catch(() => {}); }
      input.context.signal.throwIfAborted(); const responseHeaders = [...response.headers]; if (Buffer.byteLength(JSON.stringify(responseHeaders)) > 32768) throw Error("Plugin response headers too large.");
      return { status: response.status, headers: responseHeaders, body: Buffer.concat(chunks).toString("utf8") };
    } finally { await transport.close(); await proxy.close(); }
  }
  throw Error("Plugin redirect limit exceeded.");
}
