import { Domain, Digest, Name, PublisherProof, Registry } from "./schema.ts";

export async function verifyPublisherDomain(input: { registry: string; namespace: string; keyId: string; domain: string; now: Date; lookup: (name: string) => Promise<string[][]> }): Promise<PublisherProof | null> {
  const registry = Registry.parse(input.registry), namespace = Name.parse(input.namespace), keyId = Digest.parse(input.keyId), domain = Domain.parse(input.domain);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error("DNS verification timed out")), 5000); timer.unref(); });
    const records = await Promise.race([input.lookup("_mermaide-publisher." + domain), timeout]);
    if (!Array.isArray(records) || records.length > 100) return null;
    const expected = `mermaide-publisher=${registry}:${namespace}:${keyId}`;
    if (!records.some(chunks => Array.isArray(chunks) && chunks.length <= 100 && chunks.every(chunk => typeof chunk === "string" && chunk.length <= 4096) && chunks.join("") === expected)) return null;
    return PublisherProof.parse({ registry, namespace, keyId, domain, checkedAt: input.now.toISOString(), expiresAt: new Date(input.now.getTime() + 24 * 60 * 60 * 1000).toISOString() });
  } catch { return null; }
  finally { if (timer) clearTimeout(timer); }
}
