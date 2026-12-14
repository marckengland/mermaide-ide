import { EgressBlockedError, type EgressRequest, type EgressRecord } from "@mermaide/egress";
import { Settings, type Entry } from "../registry/schema.ts";
import { verifyRegistrySnapshot, inspectRegistrySnapshot, verifyRegistryArchive, type RegistrySnapshot } from "../registry/feed.ts";
import { canonical } from "../packages/signatures.ts";

export interface MarketplaceNetwork { readonly localOnly?: boolean; audit?(entry: Omit<EgressRecord, "at">): void; readonly fetch: (url: string, request: EgressRequest) => Promise<Response> }
/** Metadata fetches never become an arbitrary URL proxy or a local-only bypass. */
export async function marketplaceBytes(network: MarketplaceNetwork, url: string, limit: number, closing: AbortSignal): Promise<Buffer> {
  const signal = AbortSignal.any([closing, AbortSignal.timeout(20000)]), host = new URL(url).hostname;
  const check = () => { signal.throwIfAborted(); if (network.localOnly) { network.audit?.({ host, method: "GET", purpose: "registry", sessionId: null, status: null, bytesOut: 0, bytesIn: 0, durationMs: 0, outcome: "blocked" }); throw new EgressBlockedError(host); } };
  check();
  const response = await network.fetch(url, { purpose: "registry", method: "GET", redirect: "error", headers: { accept: "application/json, application/octet-stream" }, signal });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) { await response.body?.cancel(); throw Error("Marketplace request failed or exceeds its byte limit."); }
  const reader = response.body.getReader(), chunks: Buffer[] = []; let size = 0;
  try { for (;;) { check(); const part = await reader.read(); check(); if (part.done) break; size += part.value.length; if (size > limit) throw Error("Marketplace response exceeds its byte limit."); chunks.push(Buffer.from(part.value)); } return Buffer.concat(chunks); } finally { await reader.cancel(); reader.releaseLock(); }
}
export class MarketplaceRegistry {
  readonly settings: Settings;
  readonly network: MarketplaceNetwork;
  readonly signal: AbortSignal;
  constructor(settings: Settings, network: MarketplaceNetwork, signal: AbortSignal) { this.settings = Settings.parse(settings); this.network = network; this.signal = signal; }
  async bytes(path: string, limit: number): Promise<Buffer> {
    return marketplaceBytes(this.network, this.settings.baseUrl + path, limit, this.signal);
  }
  async snapshot(now: Date, minimumSequence: number, previous?: RegistrySnapshot): Promise<RegistrySnapshot> {
    const index = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await this.bytes("index.json", 4 * 1024 * 1024))) as RegistrySnapshot["index"];
    const revocations = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await this.bytes("revocations.json", 4 * 1024 * 1024))) as RegistrySnapshot["revocations"];
    const snapshot = { index, revocations }, verified = verifyRegistrySnapshot(snapshot, { settings: this.settings, now, minimumSequence });
    if (previous) {
      const prior = inspectRegistrySnapshot(previous, this.settings), next = inspectRegistrySnapshot(snapshot, this.settings);
      if (verified.sequence === prior.index.sequence && canonical(snapshot) !== canonical(previous)) throw Error("A registry sequence cannot change its contents.");
      for (const entry of prior.index.packages) if (!next.index.packages.some(item => item.manifest.publisher === entry.manifest.publisher && item.manifest.name === entry.manifest.name && item.manifest.version === entry.manifest.version && item.archiveDigest === entry.archiveDigest)) throw Error("Registry immutable history was removed or replaced.");
      for (const entry of prior.revocations.entries) if (!next.revocations.entries.some(item => canonical(item) === canonical(entry))) throw Error("Registry revocations cannot be removed or replaced.");
    }
    return snapshot;
  }
  async archive(entry: Entry): Promise<Buffer> { const bytes = await this.bytes(entry.path, 32 * 1024 * 1024); verifyRegistryArchive(bytes, entry, this.settings); return bytes; }
}
