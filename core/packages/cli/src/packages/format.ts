import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { KeyObject } from "node:crypto";
import { z } from "zod";
import { validatePackageFiles } from "./source.ts";
import { validateManifest, packagePath, type PackageManifest } from "./manifest.ts";
import { canonical, sha256, signEnvelope, verifyEnvelope, publicKeyId, publicPem, Envelope } from "./signatures.ts";
import { readTar, writeTar, MAX_PACKAGE_BYTES, MAX_EXPANDED_BYTES, MAX_FILES, type PackageFile } from "./tar.ts";
export type { PackageFile } from "./tar.ts";
const PUBLISHER = "application/vnd.mermaide.package.v1+json", MARKETPLACE = "application/vnd.mermaide.package-marketplace.v1+json";
const Digest = z.string().regex(/^[a-f0-9]{64}$/), Registry = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/);
const Content = z.object({ format: z.literal(1), publisher: z.string(), name: z.string(), version: z.string(), files: z.array(z.object({ path: z.string(), size: z.number().int().nonnegative(), sha256: Digest, executable: z.boolean() }).strict()).min(1).max(MAX_FILES) }).strict();
export const Scan = z.object({ status: z.literal("passed"), subject: Digest, scanner: z.string().min(1).max(100), version: z.string().min(1).max(100), at: z.iso.datetime() }).strict();
const Marketplace = z.object({ format: z.literal(1), registry: Registry, contentDigest: Digest, publisherEnvelopeDigest: Digest, scan: Scan }).strict();
const Publisher = z.object({ key: z.string().max(1024).startsWith("-----BEGIN PUBLIC KEY-----"), envelope: Envelope }).strict();
export interface VerifiedPackage extends InspectedPackage { approval: z.infer<typeof Marketplace> }
export interface InspectedPackage { manifest: PackageManifest; files: PackageFile[]; contentDigest: string; publisherKey: string; publisherEnvelopeDigest: string; trust: "publisher-integrity-only" | "marketplace-verified" }
const encode = (files: PackageFile[]) => { const bytes = zstdCompressSync(writeTar(files), { params: { [constants.ZSTD_c_compressionLevel]: 3 } }); if (bytes.length > MAX_PACKAGE_BYTES) throw Error("Compressed package bound exceeded."); return bytes; };
function decode(bytes: Buffer): PackageFile[] { if (bytes.length > MAX_PACKAGE_BYTES) throw Error("Compressed package bound exceeded."); const decoded=zstdDecompressSync(bytes, {info:true,maxOutputLength:MAX_EXPANDED_BYTES,params:{[constants.ZSTD_d_windowLogMax]:26}}) as unknown as {buffer:Buffer;engine:{bytesWritten:number}};if(!Buffer.isBuffer(decoded.buffer)||decoded.engine?.bytesWritten!==bytes.length)throw Error("Package must contain exactly one fully consumed Zstandard frame.");return readTar(decoded.buffer); }
function content(files: PackageFile[]) {
  if (files.some(file => packagePath(file.path) !== file.path)) throw Error("Invalid package content path."); const metadata = files.find(file => file.path === "mermaide-package.json"); if (!metadata) throw Error("Package manifest is missing."); const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(metadata.bytes)), manifest = validateManifest(value); if (metadata.bytes.toString() !== canonical(value)) throw Error("Package manifest must be canonical JSON.");
  validatePackageFiles(files, manifest);
  if (!files.some(file => /^LICENSE(?:\.[A-Za-z0-9_-]+)?$/.test(file.path))) throw Error("Package license content is missing.");
  if (manifest.main && !files.some(file => file.path === manifest.main)) throw Error("Package entry point is missing.");
  const payload = Content.parse({ format: 1, publisher: manifest.publisher, name: manifest.name, version: manifest.version, files: [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0).map(file => ({ path: file.path, size: file.bytes.length, sha256: sha256(file.bytes), executable: file.executable })) }); return { manifest, payload };
}
export function packPackage(files: PackageFile[], key: KeyObject | string): Buffer { const { payload } = content(files), record = { key: publicPem(key), envelope: signEnvelope(PUBLISHER, payload, key) }; return encode([...files.map(file => ({ ...file, path: "package/" + file.path })), { path: ".mermaide/publisher.json", bytes: Buffer.from(canonical(record)), executable: false }]); }
export function inspectPackage(bytes: Buffer): InspectedPackage {
  const entries = decode(bytes), publisher = entries.find(file => file.path === ".mermaide/publisher.json"); if (!publisher || publisher.executable || entries.some(file => !file.path.startsWith("package/") && ![".mermaide/publisher.json", ".mermaide/marketplace.json"].includes(file.path))) throw Error("Package contains unknown or missing metadata.");
  const record = Publisher.parse(JSON.parse(publisher.bytes.toString())); if(record.key!==publicPem(record.key)||publisher.bytes.toString()!==canonical(record))throw Error("Noncanonical publisher metadata."); const files = entries.filter(file => file.path.startsWith("package/")).map(file => ({ ...file, path: file.path.slice(8) })), { manifest, payload } = content(files), signed = Content.parse(verifyEnvelope(record.envelope, PUBLISHER, record.key));
  if (canonical(signed) !== canonical(payload)) throw Error("Package contents do not match their publisher signature."); const market = entries.find(file => file.path === ".mermaide/marketplace.json"); if (market) { const envelope = Envelope.parse(JSON.parse(market.bytes.toString())); if (envelope.payloadType !== MARKETPLACE || market.executable || market.bytes.toString()!==canonical(envelope)) throw Error("Invalid marketplace signature role."); }
  return { manifest, files, contentDigest: sha256(canonical(payload)), publisherKey: publicPem(record.key), publisherEnvelopeDigest: sha256(canonical(record.envelope)), trust: "publisher-integrity-only" };
}
export function countersignPackage(bytes: Buffer, input: { key: KeyObject | string; registry: string; scan: z.infer<typeof Scan> }): Buffer {
  const inspected = inspectPackage(bytes), scan = Scan.parse(input.scan); if (scan.subject !== inspected.contentDigest || publicKeyId(input.key) === publicKeyId(inspected.publisherKey)) throw Error("Marketplace scan/key does not satisfy independent trust."); const files = decode(bytes); if (files.some(file => file.path === ".mermaide/marketplace.json")) throw Error("Package already has a marketplace statement.");
  const value = Marketplace.parse({ format: 1, registry: input.registry, contentDigest: inspected.contentDigest, publisherEnvelopeDigest: inspected.publisherEnvelopeDigest, scan }); return encode([...files, { path: ".mermaide/marketplace.json", bytes: Buffer.from(canonical(signEnvelope(MARKETPLACE, value, input.key))), executable: false }]);
}
export function verifyPackage(bytes: Buffer, trust: { publisher: { namespace: string; key: KeyObject | string }; marketplace: { registry: string; key: KeyObject | string } }): VerifiedPackage {
  const inspected = inspectPackage(bytes); if (inspected.manifest.publisher !== trust.publisher.namespace || publicKeyId(trust.publisher.key) !== publicKeyId(inspected.publisherKey) || publicKeyId(trust.publisher.key) === publicKeyId(trust.marketplace.key)) throw Error("Publisher namespace or independent trusted keys do not match.");
  const member = decode(bytes).find(file => file.path === ".mermaide/marketplace.json"); if (!member) throw Error("Marketplace signature is required."); const statement = Marketplace.parse(verifyEnvelope(JSON.parse(member.bytes.toString()), MARKETPLACE, trust.marketplace.key)); if (statement.registry !== trust.marketplace.registry || statement.contentDigest !== inspected.contentDigest || statement.publisherEnvelopeDigest !== inspected.publisherEnvelopeDigest || statement.scan.subject !== inspected.contentDigest) throw Error("Marketplace approval does not match these contents and registry."); return { ...inspected, trust: "marketplace-verified", approval: statement };
}
