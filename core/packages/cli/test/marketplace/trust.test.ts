import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { MarketplaceService } from "../../src/marketplace/service.ts";
import { inspectRegistrySnapshot, INDEX_TYPE, REVOCATIONS_TYPE } from "../../src/registry/feed.ts";
import { canonical, signEnvelope, sha256 } from "../../src/packages/signatures.ts";
import { marketplaceFixture } from "./support.ts";

it("withdraws runtime authority even when the newly discovered revocation cannot be saved", async () => {
  const h = await marketplaceFixture(), service = new MarketplaceService(h.options);
  try {
    await service.refresh(); const review = await service.prepare({ id: "package:acme/hello", operation: "install" });
    await service.apply({ review: review.id, digest: review.digest, reviewed: true });
    unlinkSync(join(h.root, "state.json")); mkdirSync(join(h.root, "state.json"));
    h.revoke(); await h.publish();
    await expect(service.refresh()).rejects.toThrow();
    expect(h.active.size).toBe(0);
    expect((await service.list({ query: "", kind: "all", offset: 0 })).items[0]?.installed?.enabled).toBe(false);
  } finally { await service.close(); h.close(); }
});

it("does not restore a cached installation after an interrupted registry-state update", async () => {
  const h = await marketplaceFixture(); let service = new MarketplaceService(h.options);
  try {
    await service.refresh(); const review = await service.prepare({ id: "package:acme/hello", operation: "install" });
    await service.apply({ review: review.id, digest: review.digest, reviewed: true }); await service.close();
    writeFileSync(join(h.root, "pending-update"), "pending\n", { mode: 0o600 }); h.offline();
    service = new MarketplaceService(h.options); await service.start();
    expect(h.active.size).toBe(0);
    expect((await service.list({ query: "", kind: "all", offset: 0 })).registry.fresh).toBe(false);
  } finally { await service.close(); h.close(); }
});

it("retains a known revocation when a higher signed sequence tries to erase it", async () => {
  const h = await marketplaceFixture(), service = new MarketplaceService(h.options);
  try {
    await service.refresh(); const review = await service.prepare({ id: "package:acme/hello", operation: "install" });
    await service.apply({ review: review.id, digest: review.digest, reviewed: true }); h.revoke(); await h.publish(); await service.refresh();
    const old = inspectRegistrySnapshot({ index: JSON.parse(h.responses.get(h.settings.baseUrl + "index.json")!.toString()), revocations: JSON.parse(h.responses.get(h.settings.baseUrl + "revocations.json")!.toString()) }, h.settings);
    const revocations = signEnvelope(REVOCATIONS_TYPE, { ...old.revocations, sequence: 3, entries: [] }, h.marketplace.privateKey);
    const index = signEnvelope(INDEX_TYPE, { ...old.index, sequence: 3, revocationsDigest: sha256(canonical(revocations)) }, h.marketplace.privateKey);
    h.responses.set(h.settings.baseUrl + "index.json", Buffer.from(canonical(index))); h.responses.set(h.settings.baseUrl + "revocations.json", Buffer.from(canonical(revocations)));
    await expect(service.refresh()).rejects.toThrow();
    expect(h.active.size).toBe(0);
    expect((await service.list({ query: "", kind: "all", offset: 0 })).registry.sequence).toBe(2);
  } finally { await service.close(); h.close(); }
});

it("stops cached package execution when offline metadata expires", async () => {
  const h = await marketplaceFixture(), service = new MarketplaceService(h.options);
  try {
    await service.refresh(); const review = await service.prepare({ id: "package:acme/hello", operation: "install" });
    await service.apply({ review: review.id, digest: review.digest, reviewed: true }); h.advance(86400001); h.offline();
    await expect(service.refresh()).rejects.toThrow(); expect(h.active.size).toBe(0);
    await expect(service.prepare({ id: "package:acme/hello", operation: "enable" })).rejects.toThrow();
  } finally { await service.close(); h.close(); }
});

it("drains a runtime that fails after partially registering a package", async () => {
  const h = await marketplaceFixture();
  const service = new MarketplaceService({ ...h.options, runtime: { ...h.options.runtime, enable: async (id: string) => { h.active.add(id); throw Error("Partial registration failed"); } } });
  try {
    await service.refresh(); const review = await service.prepare({ id: "package:acme/hello", operation: "install" });
    await expect(service.apply({ review: review.id, digest: review.digest, reviewed: true })).rejects.toThrow();
    expect(h.active.size).toBe(0);
    expect((await service.list({ query: "hello", kind: "all", offset: 0 })).items[0]?.installed).toBeNull();
  } finally { await service.close(); h.close(); }
});

it("does not claim an installation when its approval state cannot be committed", async () => {
  const h = await marketplaceFixture(), service = new MarketplaceService(h.options);
  try {
    await service.refresh(); const review = await service.prepare({ id: "package:acme/hello", operation: "install" });
    unlinkSync(join(h.root, "state.json")); mkdirSync(join(h.root, "state.json"));
    await expect(service.apply({ review: review.id, digest: review.digest, reviewed: true })).rejects.toThrow();
    expect(h.active.size).toBe(0);
    expect((await service.list({ query: "hello", kind: "all", offset: 0 })).items[0]?.installed).toBeNull();
  } finally { await service.close(); h.close(); }
});

it("reports expired or untrusted installations as inactive before the next refresh", async () => {
  const h = await marketplaceFixture(), service = new MarketplaceService(h.options);
  try {
    await service.refresh(); const review = await service.prepare({ id: "package:acme/hello", operation: "install" });
    await service.apply({ review: review.id, digest: review.digest, reviewed: true }); h.untrust();
    expect((await service.list({})).items[0]?.installed?.active).toBe(false);
  } finally { await service.close(); h.close(); }
});

it("does not restore a package after downgrading to an incompatible host version", async () => {
  const h = await marketplaceFixture(); let service = new MarketplaceService(h.options);
  try {
    await service.refresh(); const review = await service.prepare({ id: "package:acme/hello", operation: "install" });
    await service.apply({ review: review.id, digest: review.digest, reviewed: true }); await service.close();
    service = new MarketplaceService({ ...h.options, version: "0.9.0" }); await service.start();
    expect(h.active.size).toBe(0);
  } finally { await service.close(); h.close(); }
});
