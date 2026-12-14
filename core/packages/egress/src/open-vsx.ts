import { EgressBlockedError, type Egress } from "./egress.ts";

/** A fixed registry operation, never an arbitrary URL proxy. All bytes use Core egress. */
export async function readOpenVsxMetadata(network: Pick<Egress, "fetch" | "audit" | "localOnly">, namespace: string, extension?: string): Promise<Record<string, unknown>> {
  const name = /^[a-z0-9][a-z0-9-]{0,127}$/i;
  if (!name.test(namespace) || extension !== undefined && !name.test(extension)) throw new Error("Open VSX requires a namespace or extension name.");
  const checkMode = () => {
    if (!network.localOnly) return;
    network.audit({ host: "open-vsx.org", method: "GET", purpose: "registry", sessionId: null, status: null, bytesOut: 0, bytesIn: 0, durationMs: 0, outcome: "blocked" });
    throw new EgressBlockedError("open-vsx.org");
  };
  checkMode();
  const response = await network.fetch(`https://open-vsx.org/api/${namespace.toLowerCase()}${extension === undefined ? "" : `/${extension.toLowerCase()}`}`, { purpose: "registry", method: "GET", headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) { await response.body?.cancel(); throw new Error("Open VSX metadata request failed."); }
  if (!response.body) throw new Error("Open VSX metadata response is empty.");
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      checkMode();
      const chunk = await reader.read(); if (chunk.done) break;
      size += chunk.value.length;
      if (size > 1_048_576) throw new Error("Open VSX metadata exceeds inspection bounds.");
      chunks.push(chunk.value);
    }
    checkMode();
  } finally { await reader.cancel(); }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("Open VSX metadata is not valid JSON."); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Open VSX metadata must be an object.");
  return value as Record<string, unknown>;
}
