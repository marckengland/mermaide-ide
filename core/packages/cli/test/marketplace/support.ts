import { readFileSync, readdirSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { registryFixture } from "../registry/support.ts";
import { releaseRepository } from "../../src/registry/repository.ts";
import { packPackage, inspectPackage } from "../../src/packages/format.ts";
import { canonical, publicKeyId, sha256 } from "../../src/packages/signatures.ts";
import type { PackageManifest } from "../../src/packages/manifest.ts";

export async function marketplaceFixture(input: { baseUrl?: string; now?: Date } = {}) {
  const h = registryFixture("---\nname: hello\ndescription: A reviewed greeting\n---\nRead the project instructions.\n");
  if (input.baseUrl) { h.settings.baseUrl = input.baseUrl; h.write("registry.json", h.settings); }
  const root = join(h.root, "client"); mkdirSync(root, { mode: 0o700 });
  let clock = (input.now ?? h.now).getTime(), sequence = 0, previous: string | undefined;
  const responses = new Map<string, Buffer>();
  const requests: string[] = [], active = new Set<string>(), enabled: string[] = [], disabled: string[] = [];
  let online = true, trusted = true;
  const publish = async () => {
    clock += 1000;
    const output = join(h.root, `site-${++sequence}`);
    await releaseRepository({ ...h, now: new Date(clock), output, key: h.marketplace.privateKey, ...(previous ? { previous } : {}) });
    previous = output;
    responses.clear();
    for (const name of ["index.json", "revocations.json", ...readdirSync(join(output, "packages")).map(name => "packages/" + name)]) responses.set(h.settings.baseUrl + name, readFileSync(join(output, name)));
  };
  const addVersion = (version: string, capabilities: PackageManifest["capabilities"] = {}, engines?: PackageManifest["engines"]) => {
    const manifest: PackageManifest = { ...inspectPackage(h.bytes).manifest, version, capabilities, ...(engines ? { engines } : {}) };
    const bytes = packPackage(inspectPackage(h.bytes).files.map(file => file.path === "mermaide-package.json" ? { ...file, bytes: Buffer.from(canonical(manifest)) } : file), h.publisher.privateKey);
    const digest = sha256(bytes), dir = join(h.source, "submissions/acme/hello", version); mkdirSync(dir);
    writeFileSync(join(dir, digest + ".mpkg"), bytes);
    writeFileSync(join(dir, digest + ".json"), canonical({ format: 1, registry: h.settings.registry, archiveDigest: digest, contentDigest: inspectPackage(bytes).contentDigest, publisher: "acme", name: "hello", version, publisherKeyId: publicKeyId(h.publisher.publicKey), status: "pending" }));
  };
  const options = {
    root, settings: h.settings, version: "1.0.0", clock: () => clock, workspaceTrusted: () => trusted,
    network: { fetch: async (url: string) => { requests.push(url); if (!online) throw Error("offline"); const bytes = responses.get(url); return bytes ? new Response(new Uint8Array(bytes), { headers: { "content-type": "application/json" } }) : new Response(null, { status: 404 }); } },
    runtime: { enable: async (id: string) => { active.add(id); enabled.push(id); }, disable: async (id: string) => { active.delete(id); disabled.push(id); } },
  };
  await publish();
  return { ...h, root, options, responses, requests, active, enabled, disabled, publish, addVersion, offline: () => { online = false; }, untrust: () => { trusted = false; }, advance: (ms: number) => { clock += ms; }, revoke: () => h.write("trust/revocations.json", { format: 1, entries: [{ publisher: "acme", name: "hello", version: "1.0.0", reason: "Unsafe test release" }] }), close: () => rmSync(h.root, { recursive: true, force: true }) };
}
