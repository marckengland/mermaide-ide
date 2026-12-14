import { z } from "zod";
import { inspectPackage } from "../packages/format.ts";
import { publicKeyId, publicPem, sha256 } from "../packages/signatures.ts";
import { readRegistryFile, readRegistryJson, registryFiles } from "./files.ts";
import { Digest, Domain, Name, Publisher, Registry, Settings, Version, identity } from "./schema.ts";

export const Authorization = Publisher.extend({ domain: Domain.optional() });
const Authorizations = z.object({ format: z.literal(1), publishers: z.array(Authorization).max(1000) }).strict();
const Profile = Publisher.extend({ format: z.literal(1) });
const Submission = z.object({ format: z.literal(1), registry: Registry, archiveDigest: Digest, contentDigest: Digest, publisher: Name, name: Name, version: Version, publisherKeyId: Digest, status: z.literal("pending") }).strict();
export const RevocationRequests = z.object({ format: z.literal(1), entries: z.array(z.object({ publisher: Name, name: Name, version: Version, reason: z.string().trim().min(1).max(1000) }).strict()).max(10_000) }).strict();
export function readRepository(source: string, approved: ReadonlyMap<string, { key: { id: string; key: string }; contentDigest: string; publisherEnvelopeDigest: string }> = new Map()) {
  const settings = Settings.parse(readRegistryJson(source, "registry.json")), publishers = Authorizations.parse(readRegistryJson(source, "trust/publishers.json")).publishers;
  const namespaces = new Set<string>(); for (const item of publishers) { if (namespaces.has(item.namespace)) throw Error("Duplicate namespace authorization."); namespaces.add(item.namespace); }
  const revoked = RevocationRequests.parse(readRegistryJson(source, "trust/revocations.json")).entries;
  const paths = registryFiles(source, "submissions"), submissions: { bytes: Buffer; publisher: z.infer<typeof Publisher>; domain: string | undefined; changelog: string }[] = [];
  const versions = new Set<string>(); let size = 0;
  for (const path of paths) {
    if (!/^submissions\/[a-z0-9][a-z0-9-]{0,63}\/[a-z0-9][a-z0-9-]{0,63}\/[^/]+\/[a-f0-9]{64}\.(?:mpkg|json)$/.test(path)) throw Error("Unexpected submission path.");
    if (!path.endsWith(".mpkg")) { if (!paths.includes(path.slice(0, -5) + ".mpkg")) throw Error("Orphan submission metadata."); continue; }
    const bytes = readRegistryFile(source, path, 32 * 1024 * 1024); size += bytes.length; if (size > 128 * 1024 * 1024 || submissions.length >= 1000) throw Error("Registry submissions exceed their byte/count bound.");
    const inspected = inspectPackage(bytes), metadata = Submission.parse(readRegistryJson(source, path.slice(0, -5) + ".json")), manifest = inspected.manifest;
    const expected = `submissions/${manifest.publisher}/${manifest.name}/${manifest.version}/${sha256(bytes)}.mpkg`;
    if (path !== expected || metadata.registry !== settings.registry || metadata.archiveDigest !== sha256(bytes) || metadata.contentDigest !== inspected.contentDigest || metadata.publisher !== manifest.publisher || metadata.name !== manifest.name || metadata.version !== manifest.version || metadata.publisherKeyId !== publicKeyId(inspected.publisherKey)) throw Error("Submission metadata does not bind these exact bytes and identity.");
    const authorization = publishers.find(item => item.namespace === manifest.publisher), known = approved.get(identity(manifest));
    let keys: { id: string; key: string }[];
    if (known) {
      if (known.contentDigest !== inspected.contentDigest || known.publisherEnvelopeDigest !== inspected.publisherEnvelopeDigest || known.key.id !== publicKeyId(inspected.publisherKey)) throw Error("A published version cannot be changed.");
      keys = [known.key];
    } else {
      const profile = Profile.parse(readRegistryJson(source, `publishers/${manifest.publisher}.json`)), key = authorization?.keys.find(key => key.id === publicKeyId(inspected.publisherKey));
      if (!authorization || !key || profile.namespace !== manifest.publisher || !profile.keys.some(item => item.id === key.id && publicPem(item.key) === inspected.publisherKey)) throw Error("Unapproved publisher namespace or signing key.");
      keys = authorization.keys;
    }
    if (versions.has(identity(manifest))) throw Error("A submission cannot replace or duplicate a version."); versions.add(identity(manifest));
    const changelog = inspected.files.find(file => /^changelog(?:\.md|\.txt)?$/i.test(file.path))?.bytes.toString("utf8") ?? "";
    submissions.push({ bytes, publisher: { namespace: manifest.publisher, keys }, domain: authorization?.domain, changelog });
  }
  return { settings, publishers, revoked, submissions };
}
