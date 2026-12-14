import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ConfigService, SafetyGate } from "@mermaide/config";
import { MarketplaceActivation } from "../../src/marketplace/activation.ts";
import { MarketplaceService } from "../../src/marketplace/service.ts";
import { marketplaceFixture } from "./support.ts";

async function fixture() {
  const h = await marketplaceFixture(), workspace = join(h.root, "workspace"), home = join(h.root, "home"), userConfigDir = join(home, ".mermaide");
  mkdirSync(workspace); mkdirSync(userConfigDir, { recursive: true });
  const gate = new SafetyGate({ workspace, home, userConfigDir, dataDir: join(h.root, "safety"), workspaceTrusted: true });
  let activation: MarketplaceActivation | undefined;
  const config = new ConfigService({ workspace, home, userConfigDir, connectors: [], safety: gate, additionalSources: () => activation?.sources() ?? [] });
  activation = new MarketplaceActivation({ root: join(userConfigDir, "marketplace"), workspace, dataRoot: join(h.root, "package-data"), gate, config });
  const service = new MarketplaceService({ ...h.options, runtime: activation, workspaceTrusted: () => gate.workspaceTrusted });
  await config.compile(); await service.refresh();
  return { ...h, gate, config, service, activation, done: async () => { await service.close(); await config.close(); h.close(); } };
}

it("registers reviewed package skills through the existing config compiler and withdraws cached approval on disable", async () => {
  const h = await fixture();
  try {
    const review = await h.service.prepare({ id: "package:acme/hello", operation: "install" });
    expect(h.config.last?.effective.some(item => item.kind === "skill")).toBe(false);
    await h.service.apply({ review: review.id, digest: review.digest, reviewed: true });
    const item = h.config.last?.effective.find(item => item.kind === "skill" && item.id === "skill:hello");
    expect(item).toBeDefined(); expect(h.gate.isApproved(item!)).toBe(true);
    expect(h.gate.approvedText(item!)).toContain("Read the project instructions.");
    const disable = await h.service.prepare({ id: "package:acme/hello", operation: "disable" });
    await h.service.apply({ review: disable.id, digest: disable.digest, reviewed: true });
    expect(h.config.last?.effective.some(item => item.kind === "skill")).toBe(false);
    expect(h.gate.isApproved(item!)).toBe(false);
    expect(h.gate.approvedText(item!)).toBeUndefined();
  } finally { await h.done(); }
});

it("quarantines modified managed configuration and does not grant authority to a retained item reference", async () => {
  const h = await fixture();
  try {
    const review = await h.service.prepare({ id: "package:acme/hello", operation: "install" });
    await h.service.apply({ review: review.id, digest: review.digest, reviewed: true });
    const item = h.config.last!.effective.find(item => item.id === "skill:hello")!;
    chmodSync(item.source.path, 0o600);
    writeFileSync(item.source.path, "---\nname: hello\ndescription: changed\n---\nChanged bytes.\n");
    await h.config.compile();
    expect(h.config.last?.effective.some(item => item.id === "skill:hello")).toBe(false);
    expect(h.gate.isApproved(item)).toBe(false);
    const row = (await h.service.list({ query: "hello", kind: "all", offset: 0 })).items[0];
    expect(row?.installed?.active).toBe(false);
    expect(row?.installed?.reason).toMatch(/changed|unavailable/i);
  } finally { await h.done(); }
});

it("withdraws the native config contribution during a signed revocation refresh", async () => {
  const h = await fixture();
  try {
    const review = await h.service.prepare({ id: "package:acme/hello", operation: "install" });
    await h.service.apply({ review: review.id, digest: review.digest, reviewed: true });
    const item = h.config.last!.effective.find(item => item.id === "skill:hello")!;
    h.revoke(); await h.publish(); await h.service.refresh();
    expect(h.config.last?.effective.some(item => item.id === "skill:hello")).toBe(false);
    expect(h.gate.isApproved(item)).toBe(false);
  } finally { await h.done(); }
});

it("registers managed executable ownership before loading and drains admission withdrawn during load", async () => {
  const { signedPlugin } = await import("../plugins/fixture.ts"), { verifyPackage } = await import("../../src/packages/format.ts");
  const h = await fixture(), signed = signedPlugin("export const tools=[];"), pkg = verifyPackage(signed.bytes, signed.trust);
  let admitted = true, stopped = 0;
  const activation = new MarketplaceActivation({ ...h.activation.options, admitted: () => admitted, marketplace: { registry: "example/registry", key: String(signed.trust.marketplace.key.export({ format: "pem", type: "spki" })) }, plugins: {
    review: () => ({ id: "fixture", digest: "fixture" }),
    async load() { expect(activation.admitsPlugin("example/fixture")).toBe(false); admitted = false; return []; },
    async unload() { stopped++; },
  } as unknown as import("../../src/plugins/runtime.ts").PluginRuntime });
  try {
    await expect(activation.enable("package:example/fixture", pkg, signed.bytes)).rejects.toThrow();
    expect(stopped).toBe(1); expect(activation.status("package:example/fixture").active).toBe(false); expect(activation.admitsPlugin("example/fixture")).toBe(false);
  } finally { await activation.disable("package:example/fixture"); await h.done(); }
});
