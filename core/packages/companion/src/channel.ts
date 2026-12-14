import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { equalBytes } from "@noble/ciphers/utils.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { EncryptedFrame, MAX_FRAME_BYTES, PairingKeys, PhoneHello, ServerFinish, ServerHello, type PairingOffer } from "./schemas.ts";
import { secureBytes, type SecureRandom } from "./pairing.ts";

const authentication = () => new Error("Companion authentication failed.");
const text = (parts: unknown[]) => utf8ToBytes(JSON.stringify(parts));
const proof = (key: Uint8Array, parts: unknown[]) => bytesToHex(hmac(sha256, key, text(parts)));
function verify(key: Uint8Array, parts: unknown[], received: string): void {
  if (!equalBytes(hexToBytes(proof(key, parts)), hexToBytes(received))) throw authentication();
}
const transcript = (routeId: string, serverNonce: string, phoneNonce: string) => ["mermaide-companion-v1", routeId, serverNonce, phoneNonce];

export function derivePairedSecret(secret: string, routeId: string, serverNonce: string, phoneNonce: string): string {
  const salt = sha256(text(transcript(routeId, serverNonce, phoneNonce)));
  return bytesToHex(hkdf(sha256, hexToBytes(secret), salt, utf8ToBytes("mermaide-companion-paired-device-v1"), 32));
}

export class CompanionChannel {
  #sendKey: Uint8Array;
  #receiveKey: Uint8Array;
  #send = 0;
  #receive = 0;
  #closed = false;
  #routeId: string;
  #connectionId: string;
  #random: SecureRandom;
  #direction: "core" | "phone";

  constructor(key: Uint8Array, routeId: string, serverNonce: string, phoneNonce: string, direction: "core" | "phone", random: SecureRandom) {
    this.#routeId = routeId; this.#random = random; this.#direction = direction;
    const salt = sha256(text(transcript(routeId, serverNonce, phoneNonce)));
    this.#connectionId = bytesToHex(salt);
    const core = hkdf(sha256, key, salt, utf8ToBytes("mermaide-companion-core-v1"), 32), phone = hkdf(sha256, key, salt, utf8ToBytes("mermaide-companion-phone-v1"), 32);
    this.#sendKey = direction === "core" ? core : phone;
    this.#receiveKey = direction === "core" ? phone : core;
  }

  seal(value: unknown): EncryptedFrame {
    if (this.#closed) throw new Error("Companion channel closed.");
    const json = JSON.stringify(value);
    if (json === undefined) throw new Error("Companion payload is not JSON.");
    const plain = utf8ToBytes(json);
    if (plain.length > 30_000) throw new Error("Companion frame is too large.");
    if (this.#send >= Number.MAX_SAFE_INTEGER) { this.close(); throw new Error("Companion channel closed."); }
    const sequence = this.#send + 1, nonce = secureBytes(this.#random, 24);
    const aad = text([1, this.#routeId, this.#connectionId, this.#direction, sequence]);
    const body = xchacha20poly1305(this.#sendKey, nonce, aad).encrypt(plain);
    const frame: EncryptedFrame = { version: 1, routeId: this.#routeId, connectionId: this.#connectionId, sequence, nonce: bytesToHex(nonce), body: bytesToHex(body) };
    this.#send = sequence;
    return frame;
  }

  open(input: unknown): unknown {
    if (this.#closed) throw new Error("Companion channel closed.");
    let frame: EncryptedFrame;
    try {
      if (JSON.stringify(input).length > MAX_FRAME_BYTES) throw authentication();
      frame = EncryptedFrame.parse(input);
      if (frame.routeId !== this.#routeId || frame.connectionId !== this.#connectionId) throw authentication();
    } catch { throw authentication(); }
    if (frame.sequence !== this.#receive + 1) throw new Error("Companion frame sequence rejected.");
    try {
      const direction = this.#direction === "core" ? "phone" : "core";
      const plain = xchacha20poly1305(this.#receiveKey, hexToBytes(frame.nonce), text([1, this.#routeId, this.#connectionId, direction, frame.sequence])).decrypt(hexToBytes(frame.body));
      const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain));
      this.#receive = frame.sequence;
      return value;
    } catch { throw authentication(); }
  }

  close(): void { this.#closed = true; this.#sendKey.fill(0); this.#receiveKey.fill(0); }
}

export class ServerHandshake {
  readonly hello: ServerHello;
  #key: Uint8Array;
  #random: SecureRandom;
  #closed = false;

  constructor(keys: PairingKeys, random: SecureRandom) {
    const parsed = PairingKeys.parse({ version: keys.version, relayUrl: keys.relayUrl, routeId: keys.routeId, relayToken: keys.relayToken, secret: keys.secret });
    this.#key = hexToBytes(parsed.secret); this.#random = random;
    const nonce = bytesToHex(secureBytes(random, 32));
    this.hello = { version: 1, routeId: parsed.routeId, nonce, auth: proof(this.#key, ["server-v1", parsed.routeId, nonce]) };
  }

  accept(input: unknown): { finish: ServerFinish; channel: CompanionChannel } {
    if (this.#closed) throw new Error("Companion handshake closed.");
    try {
      const phone = PhoneHello.parse(input), hello = this.hello;
      if (phone.routeId !== hello.routeId || phone.serverNonce !== hello.nonce) throw authentication();
      const parts = transcript(hello.routeId, hello.nonce, phone.nonce);
      verify(this.#key, ["phone-v1", ...parts], phone.auth);
      const connectionId = bytesToHex(sha256(text(parts))), auth = proof(this.#key, ["finish-v1", ...parts]);
      const channel = new CompanionChannel(this.#key, hello.routeId, hello.nonce, phone.nonce, "core", this.#random);
      this.close();
      return { finish: { version: 1, connectionId, auth }, channel };
    } catch { throw authentication(); }
  }

  close(): void { this.#closed = true; this.#key.fill(0); }
}

export class ClientHandshake {
  #key: Uint8Array;
  #routeId: string;
  #random: SecureRandom;
  #parts: unknown[] | undefined;
  #serverNonce = "";
  #phoneNonce = "";
  #closed = false;

  constructor(keys: PairingKeys | PairingOffer, options: { now?: number; random: SecureRandom }) {
    const { secret, routeId } = PairingKeys.parse("expiresAt" in keys ? { version: keys.version, relayUrl: keys.relayUrl, routeId: keys.routeId, relayToken: keys.relayToken, secret: keys.secret } : keys);
    if ("expiresAt" in keys && (options.now ?? Date.now()) >= keys.expiresAt) throw new Error("Companion pairing offer expired.");
    this.#key = hexToBytes(secret); this.#routeId = routeId; this.#random = options.random;
  }

  respond(input: unknown): PhoneHello {
    if (this.#closed || this.#parts) throw new Error("Companion handshake closed.");
    try {
      const hello = ServerHello.parse(input);
      if (hello.routeId !== this.#routeId) throw authentication();
      verify(this.#key, ["server-v1", hello.routeId, hello.nonce], hello.auth);
      this.#serverNonce = hello.nonce; this.#phoneNonce = bytesToHex(secureBytes(this.#random, 32));
      this.#parts = transcript(this.#routeId, this.#serverNonce, this.#phoneNonce);
      return { version: 1, routeId: this.#routeId, serverNonce: this.#serverNonce, nonce: this.#phoneNonce, auth: proof(this.#key, ["phone-v1", ...this.#parts]) };
    } catch { throw authentication(); }
  }

  finish(input: unknown): CompanionChannel {
    if (this.#closed || !this.#parts) throw new Error("Companion handshake closed.");
    try {
      const result = ServerFinish.parse(input);
      if (result.connectionId !== bytesToHex(sha256(text(this.#parts)))) throw authentication();
      verify(this.#key, ["finish-v1", ...this.#parts], result.auth);
      const channel = new CompanionChannel(this.#key, this.#routeId, this.#serverNonce, this.#phoneNonce, "phone", this.#random);
      this.close(); return channel;
    } catch { this.close(); throw authentication(); }
  }

  close(): void { this.#closed = true; this.#key.fill(0); this.#parts = undefined; }
}
