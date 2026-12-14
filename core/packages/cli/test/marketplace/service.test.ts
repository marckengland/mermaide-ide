import { expect, it } from "vitest";
import { MarketplaceService } from "../../src/marketplace/service.ts";
import { marketplaceFixture } from "./support.ts";

// Removing signature admission or inventing scan/download metadata must break this test.
it("lists independently verified packages with truthful metadata and no activation", async () => {
  const h = await marketplaceFixture(), service = new MarketplaceService(h.options);
  try {
    await service.refresh();
    const result = await service.list({ query: "hello", kind: "all", offset: 0 });
    expect(result.registry.sequence).toBe(1);
    expect(result.registry.fresh).toBe(true);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ id: "package:acme/hello", source: "package", kind: "skill", publisher: "acme", name: "hello", version: "1.0.0", scan: "passed", installCount: null, verified: false, license: "Apache-2.0", installed: null });
    expect(h.enabled).toEqual([]);
  } finally { await service.close(); h.close(); }
});

it("requires an exact, reviewed, one-use install and restores the approved installation after restart", async () => {
  const h = await marketplaceFixture(); let service = new MarketplaceService(h.options);
  try {
    await service.refresh();
    const review = await service.prepare({ id: "package:acme/hello", operation: "install", version: "1.0.0" });
    expect(review.capabilities).toEqual({}); expect(h.active.size).toBe(0);
    await expect(service.apply({ review: review.id, digest: review.digest, reviewed: false })).rejects.toThrow();
    expect(h.active.size).toBe(0);
    await service.apply({ review: review.id, digest: review.digest, reviewed: true });
    expect(h.active.has("package:acme/hello")).toBe(true);
    await expect(service.apply({ review: review.id, digest: review.digest, reviewed: true })).rejects.toThrow();
    await service.close(); h.offline();
    service = new MarketplaceService(h.options); await service.start();
    const result = await service.list({ query: "", kind: "all", offset: 0 });
    expect(result.items[0]?.installed).toMatchObject({ version: "1.0.0", enabled: true, active: true });
    expect(h.active.has("package:acme/hello")).toBe(true);
  } finally { await service.close(); h.close(); }
});

it("persists the accepted sequence and refuses rollback even after restarting offline", async () => {
  const h = await marketplaceFixture(); let service = new MarketplaceService(h.options);
  try {
    const older = new Map(h.responses);
    await service.refresh(); await h.publish(); await service.refresh();
    expect((await service.list({ query: "", kind: "all", offset: 0 })).registry.sequence).toBe(2);
    await service.close(); service = new MarketplaceService(h.options);
    h.responses.clear(); for (const [url, bytes] of older) h.responses.set(url, bytes);
    await expect(service.refresh()).rejects.toThrow();
    expect((await service.list({ query: "", kind: "all", offset: 0 })).registry.sequence).toBe(2);
  } finally { await service.close(); h.close(); }
});

it("disables a revoked installed version before refresh returns and never restores its authority", async () => {
  const h = await marketplaceFixture(); let service = new MarketplaceService(h.options);
  try {
    await service.refresh(); const review = await service.prepare({ id: "package:acme/hello", operation: "install" });
    await service.apply({ review: review.id, digest: review.digest, reviewed: true });
    h.revoke(); await h.publish(); await service.refresh();
    expect(h.active.size).toBe(0); expect(h.disabled).toContain("package:acme/hello");
    const item = (await service.list({ query: "", kind: "all", offset: 0 })).items[0];
    expect(item?.installed).toMatchObject({ enabled: false, active: false, reason: "Unsafe test release" });
    await expect(service.prepare({ id: "package:acme/hello", operation: "enable" })).rejects.toThrow();
    await service.close(); service = new MarketplaceService(h.options); await service.start();
    expect(h.active.size).toBe(0);
  } finally { await service.close(); h.close(); }
});

it("rejects a prepared installation after a newer signed snapshot revokes that version", async () => {
  const h = await marketplaceFixture(), service = new MarketplaceService(h.options);
  try {
    await service.refresh(); const review = await service.prepare({ id: "package:acme/hello", operation: "install" });
    h.revoke(); await h.publish(); await service.refresh();
    await expect(service.apply({ review: review.id, digest: review.digest, reviewed: true })).rejects.toThrow();
    expect(h.enabled).toEqual([]);
  } finally { await service.close(); h.close(); }
});

it("holds a capability-escalating update until its exact new review is confirmed", async () => {
  const h = await marketplaceFixture(), service = new MarketplaceService(h.options);
  try {
    await service.refresh(); let review = await service.prepare({ id: "package:acme/hello", operation: "install" });
    await service.apply({ review: review.id, digest: review.digest, reviewed: true });
    h.addVersion("2.0.0", { network: ["example.test"] }); await h.publish(); await service.refresh();
    review = await service.prepare({ id: "package:acme/hello", operation: "update", version: "2.0.0" });
    expect(review.added).toEqual([{ kind: "network", value: "example.test" }]);
    expect((await service.list({ query: "", kind: "all", offset: 0 })).items[0]?.installed?.version).toBe("1.0.0");
    await expect(service.apply({ review: review.id, digest: review.digest, reviewed: false })).rejects.toThrow();
    expect((await service.list({ query: "", kind: "all", offset: 0 })).items[0]?.installed?.version).toBe("1.0.0");
    await service.apply({ review: review.id, digest: review.digest, reviewed: true });
    expect((await service.list({ query: "", kind: "all", offset: 0 })).items[0]?.installed?.version).toBe("2.0.0");
  } finally { await service.close(); h.close(); }
});

it("never activates a corrupt archive, expired review or untrusted workspace", async () => {
  const h = await marketplaceFixture(), service = new MarketplaceService(h.options);
  try {
    await service.refresh(); const archive = [...h.responses.keys()].find(url => url.endsWith(".mpkg"))!;
    const saved = h.responses.get(archive)!; h.responses.set(archive, Buffer.from("corrupted archive"));
    await expect(service.prepare({ id: "package:acme/hello", operation: "install" })).rejects.toThrow();
    expect(h.enabled).toEqual([]); h.responses.set(archive, saved);
    const review = await service.prepare({ id: "package:acme/hello", operation: "install" }); h.advance(300001);
    await expect(service.apply({ review: review.id, digest: review.digest, reviewed: true })).rejects.toThrow();
    h.untrust(); await expect(service.prepare({ id: "package:acme/hello", operation: "install" })).rejects.toThrow();
    expect(h.enabled).toEqual([]);
  } finally { await service.close(); h.close(); }
});

it("supports offline disable and removal and does not re-enable a disabled package after an update", async () => {
  const h = await marketplaceFixture(), service = new MarketplaceService(h.options);
  try {
    await service.refresh(); let review = await service.prepare({ id: "package:acme/hello", operation: "install" });
    await service.apply({ review: review.id, digest: review.digest, reviewed: true });
    h.offline(); const calls = h.requests.length;
    review = await service.prepare({ id: "package:acme/hello", operation: "disable" });
    await service.apply({ review: review.id, digest: review.digest, reviewed: true });
    expect(h.active.size).toBe(0); expect(h.requests.length).toBe(calls);
    review = await service.prepare({ id: "package:acme/hello", operation: "remove" });
    await service.apply({ review: review.id, digest: review.digest, reviewed: true });
    expect((await service.list({ query: "", kind: "all", offset: 0 })).items[0]?.installed).toBeNull();
    expect(h.requests.length).toBe(calls);
  } finally { await service.close(); h.close(); }
});
it("refuses unsupported extension API majors and update plans that do not advance the installed version", async () => {
 const h = await marketplaceFixture(), service = new MarketplaceService(h.options);
 try {
  await service.refresh(); const review = await service.prepare({ id: "package:acme/hello", operation: "install" }); await service.apply({ review: review.id, digest: review.digest, reviewed: true });
  await expect(service.prepare({ id: "package:acme/hello", operation: "update", version: "1.0.0" })).rejects.toThrow();
  h.addVersion("1.1.0", {}, { mermaide: ">=1", extensionApi: "2" }); await h.publish(); await service.refresh();
  expect((await service.list({})).items[0]?.compatible).toBe(false);
  await expect(service.prepare({ id: "package:acme/hello", operation: "update" })).rejects.toThrow();
 } finally { await service.close(); h.close(); }
});
it("returns the exact selected version's metadata and compatibility", async () => {
 const h = await marketplaceFixture(), service = new MarketplaceService(h.options);
 try {
  h.addVersion("1.1.0", { network: ["api.example.com"] }, { mermaide: ">=2" }); await h.publish(); await service.refresh();
  expect((await service.list({})).items[0]).toMatchObject({ version: "1.1.0", compatible: false });
  expect(service.item("package:acme/hello", "1.0.0")).toMatchObject({ version: "1.0.0", compatible: true, capabilities: {} });
  expect(service.item("package:acme/hello", "1.1.0")).toMatchObject({ version: "1.1.0", compatible: false, capabilities: { network: ["api.example.com"] } });
 } finally { await service.close(); h.close(); }
});
