import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { packPackage, inspectPackage } from "../../src/packages/format.ts";
import { canonical, publicKeyId, publicPem, sha256 } from "../../src/packages/signatures.ts";
export function registryFixture(text = "# Hello\nRead the project instructions.", extra: { path: string; text: string }[] = []) {
  const root = mkdtempSync(join(tmpdir(), "registry-release-")); const source = join(root, "source"); mkdirSync(source);
  const publisher = generateKeyPairSync("ed25519"), marketplace = generateKeyPairSync("ed25519");
  const settings = { format: 1 as const, registry: "mermaide/registry", baseUrl: "https://mermaide.marckengland.com/registry/v1/", marketplaceKey: publicPem(marketplace.publicKey) };
  const profile = { format: 1, namespace: "acme", keys: [{ id: publicKeyId(publisher.publicKey), key: publicPem(publisher.publicKey) }] };
  const manifest = { name: "hello", publisher: "acme", version: "1.0.0", type: "skill", license: "Apache-2.0", engines: { mermaide: ">=1.0.0" }, capabilities: {}, files: ["LICENSE", "SKILL.md", ...extra.map(file => file.path)], contributes: { skills: ["SKILL.md"] } };
  const bytes = packPackage([{ path: "LICENSE", bytes: Buffer.from("Apache-2.0 fixture license"), executable: false }, { path: "SKILL.md", bytes: Buffer.from(text), executable: false }, { path: "mermaide-package.json", bytes: Buffer.from(canonical(manifest)), executable: false }, ...extra.map(file => ({ path: file.path, bytes: Buffer.from(file.text), executable: false }))], publisher.privateKey);
  const write = (name: string, value: unknown) => { writeFileSync(join(source, name), canonical(value)); };
  mkdirSync(join(source, "trust")); mkdirSync(join(source, "publishers"));
  write("registry.json", settings); write("trust/publishers.json", { format: 1, publishers: [{ namespace: profile.namespace, keys: profile.keys }] }); write("trust/revocations.json", { format: 1, entries: [] }); write("publishers/acme.json", profile);
  const digest = sha256(bytes), dir = join(source, "submissions/acme/hello/1.0.0"); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, digest + ".mpkg"), bytes); writeFileSync(join(dir, digest + ".json"), canonical({ format: 1, registry: settings.registry, archiveDigest: digest, contentDigest: inspectPackage(bytes).contentDigest, publisher: "acme", name: "hello", version: "1.0.0", publisherKeyId: profile.keys[0]!.id, status: "pending" }));
  return { root, source, bytes, digest, marketplace, publisher, settings, write, profile, now: new Date("2026-11-15T00:00:00Z"), osv: async () => ({}) };
}
