import type { KeyObject } from "node:crypto";
import { inspectPackage, verifyPackage } from "../packages/format.ts";
import { canonical, publicKeyId, publicPem, sha256, signEnvelope, verifyEnvelope, type Envelope } from "../packages/signatures.ts";
import { Entry, Index, Publisher, Revocation, Revocations, Settings, identity, type PublisherProof } from "./schema.ts";

export const INDEX_TYPE = "application/vnd.mermaide.registry-index.v1+json";
export const REVOCATIONS_TYPE = "application/vnd.mermaide.registry-revocations.v1+json";
const LIFETIME = 24 * 60 * 60 * 1000;
export interface RegistrySnapshot { index: Envelope; revocations: Envelope }
export interface ReleaseInput { bytes: Buffer; changelog: string; verification: PublisherProof | null }
export interface SnapshotInput {
  settings: Settings; publishers: readonly unknown[]; releases: readonly ReleaseInput[];
  revoked: readonly { publisher: string; name: string; version: string; reason: string }[];
  key: KeyObject | string; now: Date; sequence: number; previous?: RegistrySnapshot;
}
export function inspectRegistrySnapshot(snapshot: RegistrySnapshot, settings_: Settings) {
  const settings = Settings.parse(settings_);
  const index = Index.parse(verifyEnvelope(snapshot.index, INDEX_TYPE, settings.marketplaceKey));
  const revocations = Revocations.parse(verifyEnvelope(snapshot.revocations, REVOCATIONS_TYPE, settings.marketplaceKey));
  if (index.registry !== settings.registry || revocations.registry !== settings.registry || index.baseUrl !== settings.baseUrl || index.sequence !== revocations.sequence || index.issuedAt !== revocations.issuedAt || index.expiresAt !== revocations.expiresAt || index.revocationsDigest !== sha256(canonical(snapshot.revocations))) throw Error("Registry snapshot roles, origins or revocations do not match.");
  const versions = new Set<string>(), revoked = new Set<string>();
  for (const entry of index.packages) {
    const id = identity(entry.manifest);
    if (versions.has(id) || entry.publisherKey.id === publicKeyId(settings.marketplaceKey) || entry.path !== `packages/${entry.archiveDigest}.mpkg` || entry.scan.subject !== entry.contentDigest) throw Error("Invalid or duplicate registry version.");
    versions.add(id);
    if (entry.verification && (entry.verification.registry !== settings.registry || entry.verification.namespace !== entry.manifest.publisher || entry.verification.keyId !== entry.publisherKey.id || Date.parse(entry.verification.checkedAt) > Date.parse(index.issuedAt) || Date.parse(entry.verification.expiresAt) <= Date.parse(index.issuedAt) || Date.parse(entry.verification.expiresAt) - Date.parse(entry.verification.checkedAt) > LIFETIME)) throw Error("Publisher verification does not match the release.");
  }
  for (const item of revocations.entries) {
    const id = identity(item), entry = index.packages.find(value => identity(value.manifest) === id);
    if (revoked.has(id) || !entry || entry.archiveDigest !== item.archiveDigest) throw Error("Invalid or duplicate registry revocation.");
    revoked.add(id);
  }
  return { index, revocations };
}
export function verifyRegistrySnapshot(snapshot: RegistrySnapshot, input: { settings: Settings; now: Date; minimumSequence: number }) {
  const { index, revocations } = inspectRegistrySnapshot(snapshot, input.settings), now = input.now.getTime(), issued = Date.parse(index.issuedAt), expires = Date.parse(index.expiresAt);
  if (!Number.isSafeInteger(input.minimumSequence) || input.minimumSequence < 0 || index.sequence < input.minimumSequence || !Number.isFinite(now) || issued > now + 60_000 || expires <= now || expires <= issued || expires - issued > LIFETIME) throw Error("Registry snapshot is expired, from the future or older than the accepted sequence.");
  const revoked = new Set(revocations.entries.map(identity));
  return { sequence: index.sequence, packages: index.packages.filter(item => !revoked.has(identity(item.manifest))).map(item => ({ ...item, verification: item.verification && Date.parse(item.verification.expiresAt) > now ? item.verification : null })), revoked: revocations.entries };
}
export function verifyRegistryArchive(bytes: Buffer, input: Entry, settings_: Settings) {
  const entry = Entry.parse(input), settings = Settings.parse(settings_);
  if (sha256(bytes) !== entry.archiveDigest) throw Error("Registry archive digest mismatch.");
  const verified = verifyPackage(bytes, { publisher: { namespace: entry.manifest.publisher, key: entry.publisherKey.key }, marketplace: { registry: settings.registry, key: settings.marketplaceKey } });
  if (canonical(verified.manifest) !== canonical(entry.manifest) || verified.contentDigest !== entry.contentDigest || canonical(verified.approval.scan) !== canonical(entry.scan)) throw Error("Registry archive metadata mismatch.");
  return verified;
}
export function createRegistrySnapshot(input: SnapshotInput) {
  const settings = Settings.parse(input.settings);
  if (publicKeyId(input.key) !== publicKeyId(settings.marketplaceKey) || !Number.isFinite(input.now.getTime())) throw Error("Registry signing key or clock does not match the trusted settings.");
  const previous = input.previous ? inspectRegistrySnapshot(input.previous, settings) : undefined;
  if (!Number.isSafeInteger(input.sequence) || input.sequence !== (previous?.index.sequence ?? 0) + 1) throw Error("A registry release must advance exactly one sequence.");
  const publishers = input.publishers.map(value => Publisher.parse(value)), namespaces = new Set<string>();
  for (const publisher of publishers) { if (namespaces.has(publisher.namespace) || new Set(publisher.keys.map(key => key.id)).size !== publisher.keys.length) throw Error("Duplicate publisher authorization."); namespaces.add(publisher.namespace); }
  const entries = new Map<string, Entry>(previous?.index.packages.map(entry => [identity(entry.manifest), { ...entry, verification: entry.verification && Date.parse(entry.verification.expiresAt) > input.now.getTime() ? entry.verification : null }]) ?? []), archives = new Map<string, Buffer>();
  for (const release of input.releases) {
    const bytes = Buffer.from(release.bytes), inspected = inspectPackage(bytes), id = identity(inspected.manifest), digest = sha256(bytes);
    const key = publishers.find(publisher => publisher.namespace === inspected.manifest.publisher)?.keys.find(key => key.id === publicKeyId(inspected.publisherKey)) ?? (entries.get(id)?.archiveDigest === digest ? entries.get(id)!.publisherKey : undefined);
    if (!key || publicPem(key.key) !== inspected.publisherKey) throw Error("Publisher key has no protected namespace authorization.");
    const verified = verifyPackage(bytes, { publisher: { namespace: inspected.manifest.publisher, key: key.key }, marketplace: { registry: settings.registry, key: settings.marketplaceKey } });
    const existing = entries.get(id);
    if (archives.has(id) || existing && existing.archiveDigest !== digest) throw Error("A registry version cannot be duplicated or replaced.");
    const entry = Entry.parse({ manifest: verified.manifest, archiveDigest: digest, contentDigest: verified.contentDigest, publisherKey: key, scan: verified.approval.scan, changelog: release.changelog, installCount: null, verification: release.verification, path: `packages/${digest}.mpkg` });
    entries.set(id, entry); archives.set(id, bytes);
  }
  const revoked = new Map<string, Revocation>(previous?.revocations.entries.map(entry => [identity(entry), entry]) ?? []);
  for (const request of input.revoked) {
    const id = identity(request), entry = entries.get(id);
    if (!entry) throw Error("Cannot revoke an unknown registry version.");
    if (!revoked.has(id)) revoked.set(id, Revocation.parse({ ...request, archiveDigest: entry.archiveDigest, at: input.now.toISOString() }));
  }
  const common = { format: 1, registry: settings.registry, sequence: input.sequence, issuedAt: input.now.toISOString(), expiresAt: new Date(input.now.getTime() + LIFETIME).toISOString() };
  const revocations = signEnvelope(REVOCATIONS_TYPE, Revocations.parse({ ...common, entries: [...revoked.values()].sort((a, b) => identity(a).localeCompare(identity(b))) }), input.key);
  const index = signEnvelope(INDEX_TYPE, Index.parse({ ...common, baseUrl: settings.baseUrl, revocationsDigest: sha256(canonical(revocations)), packages: [...entries.values()].sort((a, b) => identity(a.manifest).localeCompare(identity(b.manifest))) }), input.key);
  const result = { index, revocations, archives };
  verifyRegistrySnapshot(result, { settings, now: input.now, minimumSequence: input.sequence });
  return result;
}
