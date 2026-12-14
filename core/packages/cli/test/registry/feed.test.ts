import { generateKeyPairSync } from "node:crypto";
import { expect, it } from "vitest";
import { countersignPackage, inspectPackage, packPackage } from "../../src/packages/format.ts";
import { canonical, publicKeyId, publicPem, signEnvelope } from "../../src/packages/signatures.ts";
import { createRegistrySnapshot, verifyRegistrySnapshot, verifyRegistryArchive, INDEX_TYPE, REVOCATIONS_TYPE } from "../../src/registry/feed.ts";

const now = new Date("2026-11-15T00:00:00Z");
function fixture() {
  const publisher = generateKeyPairSync("ed25519"), marketplace = generateKeyPairSync("ed25519");
  const settings = { format: 1 as const, registry: "mermaide/registry", baseUrl: "https://mermaide.marckengland.com/registry/v1/", marketplaceKey: publicPem(marketplace.publicKey) };
  const manifest = { name: "hello", publisher: "acme", version: "1.0.0", type: "skill", license: "Apache-2.0", engines: { mermaide: ">=1.0.0" }, capabilities: {}, files: ["SKILL.md", "LICENSE"], contributes: { skills: ["SKILL.md"] } };
  const unsigned = packPackage([{ path: "LICENSE", bytes: Buffer.from("Apache-2.0 fixture license"), executable: false }, { path: "mermaide-package.json", bytes: Buffer.from(canonical(manifest)), executable: false }, { path: "SKILL.md", bytes: Buffer.from("# Hello\nRead current project instructions.\n"), executable: false }], publisher.privateKey);
  const approval = { status: "passed" as const, subject: inspectPackage(unsigned).contentDigest, scanner: "mermaide-registry", version: "1.0.0", at: now.toISOString() };
  const bytes = countersignPackage(unsigned, { key: marketplace.privateKey, registry: settings.registry, scan: approval });
  const publishers = [{ namespace: "acme", keys: [{ id: publicKeyId(publisher.publicKey), key: publicPem(publisher.publicKey) }] }];
  const release = { bytes, changelog: "Initial release.", verification: null };
  const input = { settings, publishers, releases: [release], revoked: [], key: marketplace.privateKey, now, sequence: 1 };
  return { publisher, marketplace, settings, unsigned, bytes, input, release };
}
it("lists only independently verified package bytes and represents unmeasured installs as unknown", () => {
  const h = fixture(), snapshot = createRegistrySnapshot(h.input), view = verifyRegistrySnapshot(snapshot, { settings: h.settings, now, minimumSequence: 1 });
  expect(view.packages).toHaveLength(1); expect(view.packages[0]!.manifest.name).toBe("hello"); expect(view.packages[0]!.installCount).toBeNull();
  expect(view.packages[0]!.scan.subject).toBe(inspectPackage(h.unsigned).contentDigest);
  expect(verifyRegistryArchive(h.bytes, view.packages[0]!, h.settings).trust).toBe("marketplace-verified");
  expect(() => verifyRegistryArchive(Buffer.from("different bytes"), view.packages[0]!, h.settings)).toThrow();
});
it("rejects publisher-only archives, unregistered keys, wrong registry and duplicate version identities", () => {
  const h = fixture();
  expect(() => createRegistrySnapshot({ ...h.input, releases: [{ ...h.release, bytes: h.unsigned }] })).toThrow();
  expect(() => createRegistrySnapshot({ ...h.input, publishers: [] })).toThrow();
  expect(() => createRegistrySnapshot({ ...h.input, settings: { ...h.settings, registry: "other/registry" } })).toThrow();
  expect(() => createRegistrySnapshot({ ...h.input, releases: [h.release, h.release] })).toThrow();
  expect(() => createRegistrySnapshot({ ...h.input, key: h.publisher.privateKey })).toThrow();
});
it("binds index and revocations to the registry, role, sequence and expiration", () => {
  const h = fixture(), snapshot = createRegistrySnapshot(h.input);
  expect(() => verifyRegistrySnapshot(snapshot, { settings: h.settings, now: new Date("2026-11-17T00:00:00Z"), minimumSequence: 0 })).toThrow();
  expect(() => verifyRegistrySnapshot(snapshot, { settings: h.settings, now, minimumSequence: 2 })).toThrow();
  expect(() => verifyRegistrySnapshot(snapshot, { settings: { ...h.settings, registry: "other/registry" }, now, minimumSequence: 0 })).toThrow();
  expect(() => verifyRegistrySnapshot({ ...snapshot, revocations: snapshot.index }, { settings: h.settings, now, minimumSequence: 0 })).toThrow();
  expect(() => verifyRegistrySnapshot({ ...snapshot, revocations: signEnvelope(REVOCATIONS_TYPE, { format: 1, registry: h.settings.registry, sequence: 2, issuedAt: now.toISOString(), expiresAt: "2026-11-16T00:00:00.000Z", entries: [] }, h.marketplace.privateKey) }, { settings: h.settings, now, minimumSequence: 0 })).toThrow();
  expect(INDEX_TYPE).not.toBe(REVOCATIONS_TYPE);
});
it("retains signed revoked versions across releases and never silently re-enables them", () => {
  const h = fixture(), first = createRegistrySnapshot(h.input);
  const second = createRegistrySnapshot({ ...h.input, sequence: 2, previous: first, revoked: [{ publisher: "acme", name: "hello", version: "1.0.0", reason: "Unsafe behavior confirmed." }] });
  const view = verifyRegistrySnapshot(second, { settings: h.settings, now, minimumSequence: 2 });
  expect(view.packages).toHaveLength(0); expect(view.revoked).toMatchObject([{ publisher: "acme", name: "hello", version: "1.0.0", reason: "Unsafe behavior confirmed." }]);
  const third = createRegistrySnapshot({ ...h.input, sequence: 3, previous: second, revoked: [] });
  expect(verifyRegistrySnapshot(third, { settings: h.settings, now, minimumSequence: 3 }).packages).toHaveLength(0);
  expect(() => createRegistrySnapshot({ ...h.input, sequence: 2, previous: second })).toThrow();
  expect(() => createRegistrySnapshot({ ...h.input, sequence: 3, previous: second, releases: [{ ...h.release, bytes: Buffer.from("changed version") }] })).toThrow();
});

it("refuses private PEMs and trailing data in public metadata key fields", () => {
  const h = fixture(), publisherPrivate = h.publisher.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), marketplacePrivate = h.marketplace.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  for (const key of [publisherPrivate, publicPem(h.publisher.publicKey) + "accidental confidential text"]) {
    expect(() => createRegistrySnapshot({ ...h.input, publishers: [{ namespace: "acme", keys: [{ id: publicKeyId(h.publisher.publicKey), key }] }] })).toThrow();
  }
  expect(() => createRegistrySnapshot({ ...h.input, settings: { ...h.settings, marketplaceKey: marketplacePrivate } })).toThrow();
});
