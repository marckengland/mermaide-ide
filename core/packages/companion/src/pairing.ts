import { bytesToHex } from "@noble/hashes/utils.js";
import { PairingOffer } from "./schemas.ts";

export type SecureRandom = (length: number) => Uint8Array;
export function secureBytes(random: SecureRandom, length: number): Uint8Array {
  const value = random(length);
  if (!(value instanceof Uint8Array) || value.length !== length) throw new Error("Secure random bytes are unavailable.");
  return new Uint8Array(value);
}

export function validateRelayUrl(value: string, allowLoopback = false): string {
  try {
    const url = new URL(value);
    const loopback = allowLoopback && ["127.0.0.1", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !(loopback && url.protocol === "http:")) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error();
    return url.origin;
  } catch { throw new Error("The relay must be an HTTPS origin without credentials, path, query, or fragment."); }
}

export function createPairingOffer(options: { relayUrl: string; now: number; random: SecureRandom; allowLoopback?: boolean }): PairingOffer {
  return PairingOffer.parse({ version: 1, relayUrl: validateRelayUrl(options.relayUrl, options.allowLoopback),
    routeId: bytesToHex(secureBytes(options.random, 32)), relayToken: bytesToHex(secureBytes(options.random, 32)),
    secret: bytesToHex(secureBytes(options.random, 32)), expiresAt: options.now + 120_000 });
}

export function decodePairingOffer(text: string, options: { now: number; allowLoopback?: boolean }): PairingOffer {
  let offer: PairingOffer;
  try {
    if (text.length > 8192) throw new Error();
    offer = PairingOffer.parse(JSON.parse(text));
    offer.relayUrl = validateRelayUrl(offer.relayUrl, options.allowLoopback);
  } catch { throw new Error("Invalid companion pairing offer."); }
  if (options.now >= offer.expiresAt || offer.expiresAt > options.now + 120_000) throw new Error("Companion pairing offer expired or has an invalid lifetime.");
  return offer;
}
