import { z } from "zod";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { CompanionPacket, CompanionReply, CompanionRequest, PairingKeys, hex32, type CompanionDevice } from "@mermaide/protocol";
import { ClientHandshake, type CompanionChannel, derivePairedSecret } from "./channel.ts";
import { decodePairingOffer, secureBytes, validateRelayUrl, type SecureRandom } from "./pairing.ts";
import { RelayTransport } from "./transport.ts";

export const PhoneCredential = z.object({ version: z.literal(1), keys: PairingKeys, bootstrap: z.boolean(), expiresAt: z.number().int().nonnegative().nullable(), candidate: hex32.optional() }).strict().refine(value => value.bootstrap ? value.expiresAt !== null : value.expiresAt === null && value.candidate === undefined);
export type PhoneCredential = z.infer<typeof PhoneCredential>;
type Command<T> = T extends { id: string; type: string } ? T["type"] extends "identify" ? never : Omit<T, "id"> : never;
export type PhoneCommand = Command<CompanionRequest>;
export interface PhoneState { state: "unpaired" | "connecting" | "pending" | "paired" | "offline"; relayUrl: string | null; routeId: string | null; device: CompanionDevice | null; error: "storage" | "offline" | "expired" | null }
export interface PhoneStore { load(): Promise<unknown>; save(value: PhoneCredential): Promise<void>; clear(): Promise<void> }
interface Options { store: PhoneStore; fetch: typeof globalThis.fetch; random: SecureRandom; name: string; allowLoopback?: boolean; now?: () => number; changed: (state: PhoneState) => void; event?: (reply: Extract<CompanionReply, { type: "changed" | "handoff" }>) => void }
interface Connection { abort: AbortController; signal: AbortSignal; transport: RelayTransport; channel?: CompanionChannel; outgoing: Promise<void>; paired: boolean }
interface Pending { request: CompanionRequest; resolve: (value: CompanionReply) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
const unavailable = () => new Error("Companion result is unavailable. Refresh before retrying an action.");
const wait = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => { const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); }; const timer = setTimeout(finish, ms); signal.addEventListener("abort", finish, { once: true }); if (signal.aborted) finish(); });

/** Platform-independent phone state. Native adapters provide all I/O and secure randomness. */
export class PhoneClient {
  #options: Options;
  #credential: PhoneCredential | undefined;
  #state: PhoneState = { state: "unpaired", relayUrl: null, routeId: null, device: null, error: null };
  #life: AbortController | undefined;
  #connection: Connection | undefined;
  #loop: Promise<void> | undefined;
  #native: Promise<unknown> = Promise.resolve();
  #pending = new Map<string, Pending>();
  #closed = false;
  constructor(options: Options) { this.#options = options; }
  get state(): PhoneState { return { ...this.#state, device: this.#state.device ? { ...this.#state.device } : null }; }
  #now(): number { return this.#options.now?.() ?? Date.now(); }
  #emit(state: PhoneState["state"], error: PhoneState["error"] = null, device = this.#state.device): void {
    this.#state = { state, error, device, relayUrl: this.#credential?.keys.relayUrl ?? null, routeId: this.#credential?.keys.routeId ?? null };
    try { this.#options.changed(this.state); } catch {}
  }
  #serialize<T>(work: () => Promise<T>): Promise<T> { const task = this.#native.then(async () => { if (this.#closed) throw unavailable(); return work(); }); this.#native = task.catch(() => {}); return task; }
  #identity(): CompanionRequest { return CompanionRequest.parse({ id: "identify_0001", type: "identify", name: this.#options.name }); }
  async #save(value: PhoneCredential): Promise<void> { const parsed = PhoneCredential.parse(value); await this.#options.store.save(parsed); this.#credential = parsed; }

  start(): Promise<void> {
    return this.#serialize(async () => {
      await this.#stop(); this.#cancel();
      try {
        this.#identity(); const saved = await this.#options.store.load();
        this.#credential = saved === null || saved === undefined ? undefined : PhoneCredential.parse(saved);
        if (this.#credential) { validateRelayUrl(this.#credential.keys.relayUrl, this.#options.allowLoopback); this.#launch(); }
        else this.#emit("unpaired", null, null);
      } catch { this.#credential = undefined; this.#emit("unpaired", "storage", null); }
    });
  }
  pair(text: string): Promise<void> {
    return this.#serialize(async () => {
      let value: PhoneCredential;
      try { this.#identity(); const offer = decodePairingOffer(text, { now: this.#now(), allowLoopback: this.#options.allowLoopback ?? false }); value = { version: 1, keys: PairingKeys.parse({ version: 1, relayUrl: offer.relayUrl, routeId: offer.routeId, relayToken: offer.relayToken, secret: offer.secret }), bootstrap: true, expiresAt: offer.expiresAt }; }
      catch { throw new Error("The pairing code is invalid or expired."); }
      await this.#stop(); this.#cancel();
      try { await this.#save(value); this.#emit("connecting", null, null); this.#launch(); }
      catch { this.#credential = undefined; this.#emit("unpaired", "storage", null); throw new Error("Phone pairing storage is unavailable."); }
    });
  }
  pause(): Promise<void> { return this.#serialize(async () => { await this.#stop(); this.#cancel(); this.#emit(this.#credential ? "offline" : "unpaired"); }); }
  forget(): Promise<void> { return this.#serialize(async () => { await this.#stop(); this.#cancel(); this.#credential = undefined; try { await this.#options.store.clear(); this.#emit("unpaired", null, null); } catch { this.#emit("unpaired", "storage", null); throw unavailable(); } }); }
  async close(): Promise<void> { this.#closed = true; this.#life?.abort(); this.#connection?.abort.abort(); await this.#native; await this.#stop(); this.#cancel(); this.#credential = undefined; }

  request(command: PhoneCommand): Promise<CompanionReply> {
    const connection = this.#connection;
    if (this.#closed || this.#state.state !== "paired" || !connection?.paired || connection.signal.aborted) return Promise.reject(new Error("The phone is not paired and connected."));
    if (this.#pending.size >= 8) return Promise.reject(new Error("Wait for the pending companion actions."));
    const request = CompanionRequest.parse({ ...command, id: bytesToHex(secureBytes(this.#options.random, 16)) });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(request.id); reject(unavailable()); }, 30_000);
      this.#pending.set(request.id, { request, resolve, reject, timer });
      void this.#send(connection, request).catch(() => connection.abort.abort());
    });
  }
  #cancel(): void { for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(unavailable()); } this.#pending.clear(); }
  #launch(): void { if (!this.#credential || this.#closed) return; const life = new AbortController(); this.#life = life; this.#loop = this.#run(life); }
  #disconnect(): void { const connection = this.#connection; this.#connection = undefined; connection?.abort.abort(); connection?.channel?.close(); }
  async #stop(): Promise<void> { this.#life?.abort(); this.#disconnect(); await this.#loop; this.#loop = undefined; this.#life = undefined; }
  #transport(): RelayTransport { const keys = this.#credential!.keys; return new RelayTransport({ relayUrl: keys.relayUrl, routeId: keys.routeId, authToken: keys.relayToken, fetch: this.#options.fetch, allowLoopback: this.#options.allowLoopback ?? false }); }

  async #run(life: AbortController): Promise<void> {
    let backoff = 250;
    while (!life.signal.aborted && !this.#closed && this.#credential) {
      let handshake: ClientHandshake | undefined;
      try {
        const record = this.#credential, expired = record.bootstrap && record.expiresAt! <= this.#now();
        if (expired && !record.candidate) { this.#emit("unpaired", "expired", null); break; }
        this.#emit("connecting");
        const abort = new AbortController(), connection: Connection = { abort, signal: AbortSignal.any([life.signal, abort.signal]), transport: this.#transport(), outgoing: Promise.resolve(), paired: false }; this.#connection = connection;
        const packets: unknown[] = [];
        const next = async (): Promise<CompanionPacket> => { while (!packets.length) packets.push(...await connection.transport.poll(connection.signal)); return CompanionPacket.parse(packets.shift()); };
        await connection.transport.send({ kind: "knock", nonce: bytesToHex(secureBytes(this.#options.random, 32)) }, connection.signal);
        const handshakeSignal = AbortSignal.timeout(10_000), timeout = () => abort.abort(); handshakeSignal.addEventListener("abort", timeout, { once: true });
        let packet = await next(); while (packet.kind !== "hello") packet = await next();
        let response;
        try {
          if (expired) throw unavailable();
          handshake = new ClientHandshake(record.keys, { random: this.#options.random }); response = handshake.respond(packet.hello);
        } catch {
          handshake?.close();
          if (!record.candidate) throw unavailable();
          const promoted = { version: 1 as const, keys: { ...record.keys, secret: record.candidate }, bootstrap: false, expiresAt: null };
          handshake = new ClientHandshake(promoted.keys, { random: this.#options.random }); response = handshake.respond(packet.hello);
          await this.#save(promoted);
        }
        if (this.#credential!.bootstrap) {
          const candidate = derivePairedSecret(record.keys.secret, record.keys.routeId, packet.hello.nonce, response.nonce);
          await this.#save({ ...record, candidate }); // Persist BEFORE Core can commit its one-use QR transition.
        }
        await connection.transport.send({ kind: "phone", hello: response }, connection.signal);
        packet = await next(); while (packet.kind !== "finish") packet = await next();
        connection.channel = handshake.finish(packet.finish); handshake = undefined;
        handshakeSignal.removeEventListener("abort", timeout);
        if (this.#credential!.bootstrap) {
          const current = this.#credential!;
          await this.#save({ version: 1, keys: { ...current.keys, secret: current.candidate! }, bootstrap: false, expiresAt: null });
        }
        await this.#send(connection, this.#identity());
        while (!connection.signal.aborted && !this.#closed) {
          const packet = await next();
          if (packet.kind === "wake") throw unavailable();
          if (packet.kind !== "frame") continue;
          const reply = CompanionReply.parse(connection.channel.open(packet.frame));
          if (reply.type === "pairing" && reply.id === "identify_0001") {
            const fingerprint = bytesToHex(sha256(hexToBytes(this.#credential!.keys.secret))).slice(0, 16);
            if (reply.device.fingerprint !== fingerprint) throw unavailable();
            connection.paired = reply.state === "paired"; backoff = 250; this.#emit(reply.state, null, reply.device);
            if (connection.paired) for (const value of this.#pending.values()) await this.#send(connection, value.request);
          } else if (reply.type === "changed" || reply.type === "handoff") {
            if (connection.paired) { try { this.#options.event?.(reply); } catch {} }
          } else if ("id" in reply && reply.id !== null) {
            const pending = this.#pending.get(reply.id);
            if (pending && connection.paired) { this.#pending.delete(reply.id); clearTimeout(pending.timer); pending.resolve(reply); }
          }
        }
      } catch { if (!life.signal.aborted && !this.#closed) this.#emit("offline", "offline"); }
      finally { handshake?.close(); this.#disconnect(); }
      if (life.signal.aborted || this.#closed) break;
      await wait(backoff, life.signal); backoff = Math.min(30_000, backoff * 2);
    }
  }
  #send(connection: Connection, value: CompanionRequest): Promise<void> {
    const result = connection.outgoing.then(async () => {
      if (connection.signal.aborted || this.#closed || this.#connection !== connection || !connection.channel) throw unavailable();
      await connection.transport.send({ kind: "frame", frame: connection.channel.seal(value) }, connection.signal);
    });
    connection.outgoing = result.catch(() => {}); return result;
  }
}
