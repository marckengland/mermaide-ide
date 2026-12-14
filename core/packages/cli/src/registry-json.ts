import type { EgressRequest } from "@mermaide/egress";

/** Registry calls share Core egress and a byte limit; response bodies never become error logs. */
export async function registryJson(network: { readonly fetch: (url: string, request: EgressRequest) => Promise<Response> }, url: string, request: Omit<EgressRequest, "purpose">, limit = 20_971_520): Promise<unknown> {
  const response = await network.fetch(url, { ...request, purpose: "registry" });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`Registry request failed with HTTP ${response.status}.`); }
  if (!response.body) throw new Error("The registry response is empty.");
  const chunks: Uint8Array[] = []; let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const chunk = await reader.read(); if (chunk.done) break;
      size += chunk.value.length; if (size > limit) throw new Error("The registry response exceeds inspection bounds.");
      chunks.push(chunk.value);
    }
  } finally { await reader.cancel(); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}
