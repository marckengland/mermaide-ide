import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { z } from "zod";

export const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical((value as Record<string, unknown>)[key])).join(",") + "}";
}
export function ed25519(key: KeyObject | string, privatePart = false): KeyObject {
  const parsed = typeof key === "string" ? privatePart ? createPrivateKey(key) : createPublicKey(key) : key;
  if (parsed.asymmetricKeyType !== "ed25519" || privatePart && parsed.type !== "private") throw Error("An Ed25519 signing key is required.");
  return parsed;
}
export const publicPem = (key: KeyObject | string) => { const parsed = ed25519(key); return (parsed.type === "private" ? createPublicKey(parsed) : parsed).export({ type: "spki", format: "pem" }).toString(); };
export const publicKeyId = (key: KeyObject | string) => sha256((createPublicKey(publicPem(key))).export({ type: "spki", format: "der" }));
/** DSSE v1.0.2 PAE binds exact bytes to a distinct application/role type. */
export function pae(type: string, bytes: Buffer): Buffer { const tag = Buffer.from(type); return Buffer.concat([Buffer.from(`DSSEv1 ${tag.length} `), tag, Buffer.from(` ${bytes.length} `), bytes]); }
const Base64 = z.string().max(4 * 1024 * 1024).regex(/^[A-Za-z0-9+/_-]*={0,2}$/);
export const Envelope = z.object({ payloadType: z.string().max(200), payload: Base64, signatures: z.array(z.object({ keyid: z.string().regex(/^[a-f0-9]{64}$/), sig: Base64 }).strict()).length(1) }).strict();
export type Envelope = z.infer<typeof Envelope>;
export function signEnvelope(type: string, value: unknown, key: KeyObject | string): Envelope { const bytes = Buffer.from(canonical(value)), signing = ed25519(key, true); return { payloadType: type, payload: bytes.toString("base64"), signatures: [{ keyid: publicKeyId(signing), sig: sign(null, pae(type, bytes), signing).toString("base64") }] }; }
export function verifyEnvelope(input: unknown, type: string, key: KeyObject | string): unknown {
  const envelope = Envelope.parse(input), signature = envelope.signatures[0]!, bytes = Buffer.from(envelope.payload, "base64"), publicKey = ed25519(createPublicKey(publicPem(key)));
  if (envelope.payloadType !== type || signature.keyid !== publicKeyId(publicKey) || !verify(null, pae(type, bytes), publicKey, Buffer.from(signature.sig, "base64"))) throw Error("Package signature is invalid for the trusted role.");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}
