import { generateKeyPairSync } from "node:crypto";
import { packPackage, inspectPackage, countersignPackage } from "../../src/packages/format.ts";
import { canonical } from "../../src/packages/signatures.ts";
import type { PackageManifest } from "../../src/packages/manifest.ts";
export function signedPlugin(code: string, capabilities: PackageManifest["capabilities"] = {}, version = "1.0.0", type: PackageManifest["type"] = "plugin") {
  const publisher = generateKeyPairSync("ed25519"), marketplace = generateKeyPairSync("ed25519");
  const manifest: PackageManifest = { name: "fixture", publisher: "example", version, type, main: "main.mjs", license: "MIT", engines: { mermaide: ">=1" }, files: ["LICENSE", "main.mjs"], capabilities };
  const files = [{ path: "LICENSE", bytes: Buffer.from("MIT fixture license"), executable: false }, { path: "main.mjs", bytes: Buffer.from(code), executable: false }, { path: "mermaide-package.json", bytes: Buffer.from(canonical(manifest)), executable: false }];
  const original = packPackage(files, publisher.privateKey), digest = inspectPackage(original).contentDigest;
  const trust = { publisher: { namespace: "example", key: publisher.publicKey }, marketplace: { registry: "example/registry", key: marketplace.publicKey } };
  return { original, bytes: countersignPackage(original, { key: marketplace.privateKey, registry: "example/registry", scan: { status: "passed", subject: digest, scanner: "fixture", version: "1", at: "2026-11-15T00:00:00.000Z" } }), trust };
}
