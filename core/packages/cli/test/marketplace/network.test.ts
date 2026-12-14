import { expect, it } from "vitest";
import { MarketplaceRegistry } from "../../src/marketplace/registry.ts";
import { marketplaceFixture } from "./support.ts";

it("refuses registry bytes in local-only mode even when the host was allowlisted", async () => {
  const h = await marketplaceFixture(), audit: unknown[] = [];
  try {
    const network = { ...h.options.network, localOnly: true, audit: (entry: unknown) => { audit.push(entry); } };
    const registry = new MarketplaceRegistry(h.settings, network, new AbortController().signal);
    await expect(registry.bytes("index.json", 1024 * 1024)).rejects.toThrow();
    expect(h.requests).toEqual([]); expect(audit).toHaveLength(1);
  } finally { h.close(); }
});

it("discards a registry response if local-only mode changes during its body", async () => {
  const h = await marketplaceFixture(); let localOnly = false;
  try {
    const network = { get localOnly() { return localOnly; }, audit() {}, async fetch() { return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("{}")); localOnly = true; controller.close(); } })); } };
    const registry = new MarketplaceRegistry(h.settings, network, new AbortController().signal);
    await expect(registry.bytes("index.json", 1024)).rejects.toThrow();
  } finally { h.close(); }
});
