import type { KeyObject } from "node:crypto";
import type { OsvPort } from "../../../config/src/osv.ts";
import { countersignPackage, inspectPackage } from "../packages/format.ts";
import { publicKeyId, sha256 } from "../packages/signatures.ts";
import { createRegistrySnapshot, verifyRegistryArchive, verifyRegistrySnapshot } from "./feed.ts";
import { readRegistryJson, readSite, writeSite } from "./files.ts";
import { identity, Settings } from "./schema.ts";
import { verifyPublisherDomain } from "./publishers.ts";
import { scanRegistryPackage } from "./scan.ts";
import { readRepository } from "./submissions.ts";

interface ScanInput { source: string; now: Date; osv: OsvPort; signal?: AbortSignal; previous?: string }
export async function scanRepository(input: ScanInput) {
  const settings = Settings.parse(readRegistryJson(input.source, "registry.json")), previous = input.previous ? readSite(input.previous, settings) : undefined;
  const approved = new Map<string, { key: { id: string; key: string }; contentDigest: string; publisherEnvelopeDigest: string }>();
  for (const entry of previous?.index.packages ?? []) {
    const verified = verifyRegistryArchive(previous!.archives.get(entry.path)!, entry, settings);
    approved.set(identity(entry.manifest), { key: entry.publisherKey, contentDigest: verified.contentDigest, publisherEnvelopeDigest: verified.publisherEnvelopeDigest });
  }
  const repository = readRepository(input.source, approved), reports = [], retainedRevoked: string[] = [];
  const revoked = new Set([...(previous?.revocations.entries ?? []).map(identity), ...repository.revoked.map(identity)]);
  for (const submission of repository.submissions) {
    const inspected = inspectPackage(submission.bytes), id = identity(inspected.manifest), existing = previous?.index.packages.find(entry => identity(entry.manifest) === id);
    if (existing) {
      const prior = previous!.archives.get(existing.path); if (!prior) throw Error("Previous immutable archive is unavailable.");
      const verified = verifyRegistryArchive(prior, existing, repository.settings);
      if (verified.contentDigest !== inspected.contentDigest || verified.publisherEnvelopeDigest !== inspected.publisherEnvelopeDigest || publicKeyId(verified.publisherKey) !== publicKeyId(inspected.publisherKey)) throw Error("A published version cannot be changed.");
    }
    const report = await scanRegistryPackage({ bytes: submission.bytes, publisher: submission.publisher, registry: repository.settings.registry, now: input.now, osv: input.osv, ...(input.signal ? { signal: input.signal } : {}) });
    reports.push(report); if (existing && revoked.has(id) && (report.status !== "passed" || !report.complete)) retainedRevoked.push(id);
  }
  const releaseAllowed = reports.every((report, index) => report.status === "passed" && report.complete || retainedRevoked.includes(identity(inspectPackage(repository.submissions[index]!.bytes).manifest)));
  return { ...repository, reports, retainedRevoked, releaseAllowed };
}
export async function releaseRepository(input: ScanInput & { output: string; previous?: string; key: KeyObject | string; lookup?: (name: string) => Promise<string[][]> }) {
  const repository = await scanRepository(input);
  if (!repository.releaseAllowed) throw Error("Registry release blocked by incomplete or unsafe scan findings.");
  const settings = repository.settings;
  if (publicKeyId(input.key) !== publicKeyId(settings.marketplaceKey)) throw Error("Release signer does not match the protected marketplace key.");
  const previous = input.previous ? readSite(input.previous, settings) : undefined, releases = [], archives = new Map(previous?.archives);
  for (let i = 0; i < repository.submissions.length; i++) {
    const submission = repository.submissions[i]!, report = repository.reports[i]!, inspected = inspectPackage(submission.bytes), existing = previous?.index.packages.find(entry => identity(entry.manifest) === identity(inspected.manifest));
    let bytes: Buffer;
    if (existing) {
      const prior = archives.get(existing.path); if (!prior) throw Error("Previous immutable archive is unavailable.");
      const verified = verifyRegistryArchive(prior, existing, settings);
      if (verified.contentDigest !== inspected.contentDigest || verified.publisherEnvelopeDigest !== inspected.publisherEnvelopeDigest || publicKeyId(verified.publisherKey) !== report.publisherKeyId) throw Error("A published version cannot be changed.");
      bytes = prior;
    } else bytes = countersignPackage(submission.bytes, { key: input.key, registry: settings.registry, scan: { status: "passed", subject: report.contentDigest, scanner: report.scanner, version: report.version, at: report.at } });
    const verification = submission.domain && input.lookup ? await verifyPublisherDomain({ registry: settings.registry, namespace: submission.publisher.namespace, keyId: report.publisherKeyId, domain: submission.domain, now: input.now, lookup: input.lookup }) : null;
    releases.push({ bytes, changelog: submission.changelog, verification });
  }
  const snapshot = createRegistrySnapshot({ settings, publishers: repository.publishers.map(({ namespace, keys }) => ({ namespace, keys })), releases, revoked: repository.revoked, key: input.key, now: input.now, sequence: (previous?.index.sequence ?? 0) + 1, ...(previous ? { previous: previous.snapshot } : {}) });
  for (const bytes of snapshot.archives.values()) archives.set(`packages/${sha256(bytes)}.mpkg`, bytes);
  return writeSite(input.output, input.source, snapshot, archives, { settings, now: input.now });
}
export function verifySite(input: { directory: string; settings: Settings; now: Date; minimumSequence: number }) {
  const site = readSite(input.directory, input.settings);
  return verifyRegistrySnapshot(site.snapshot, { settings: input.settings, now: input.now, minimumSequence: input.minimumSequence });
}
