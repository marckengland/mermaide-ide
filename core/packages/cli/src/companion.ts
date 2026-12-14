import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CompanionChannel, RelayTransport, ServerHandshake, createPairingOffer, derivePairedSecret } from "@mermaide/companion";
import { CompanionConfirmRequest, CompanionPacket, CompanionReply, CompanionRequest, CompanionStatus, PairingKeys, type PairingOffer, type SessionId } from "@mermaide/protocol";
import type { createCompanionReader } from "@mermaide/storage";
import { createCompanionActions, type CompanionRuntime } from "./companion-actions.ts";
import { CompanionStore, type StoredCompanion } from "./companion-store.ts";

interface Options {
  store: CompanionStore;
  workspaceHash: string;
  reader: ReturnType<typeof createCompanionReader>;
  runtime: (signal: AbortSignal) => CompanionRuntime;
  fetch: typeof globalThis.fetch;
  allowLoopback?: boolean;
  now?: () => number;
  changed: (status: CompanionStatus) => void;
  desktopHandoff: (sessionId: SessionId) => void;
  warn?: (message: string) => void;
}
interface Connection {
  transport: RelayTransport;
  abort: AbortController;
  signal: AbortSignal;
  handshake?: ServerHandshake;
  channel?: CompanionChannel;
  identified: boolean;
  outgoing: Promise<void>;
}
const unavailable = () => new Error("Companion relay is unavailable or blocked.");

/** One paired workspace, one serialized state writer, and no generic remote Core proxy. */
export class CompanionService {
  #options: Options;
  #stored: StoredCompanion | undefined;
  #life: AbortController | undefined;
  #loop: Promise<void> | undefined;
  #connection: Connection | undefined;
  #native: Promise<unknown> = Promise.resolve();
  #closed = false;
  #paused = false;
  #notification: ReturnType<typeof setTimeout> | undefined;
  #pendingNotice: "changed" | "attention" | "failure" = "changed";
  #pendingSession: SessionId | undefined;

  constructor(options: Options) { this.#options = options; }
  #now(): number { return this.#options.now?.() ?? Date.now(); }
  #expired(): boolean { const expiry = this.#stored?.metadata.expiresAt; return expiry !== null && expiry !== undefined && expiry <= this.#now(); }
  #trusted(connection: Connection): boolean { return !this.#closed && !this.#paused && !connection.signal.aborted && this.#connection === connection && connection.identified && this.#stored?.metadata.state === "paired"; }
  #emit(): void { try { this.#options.changed(this.status()); } catch {} }

  status(): CompanionStatus {
    const meta = this.#stored?.metadata;
    if (!meta || this.#expired()) return { version: 1, state: "off", relayUrl: null, routeId: null, device: null, expiresAt: null, connected: false };
    return CompanionStatus.parse({ version: 1, state: meta.state === "scanned" ? "offered" : meta.state, relayUrl: meta.relayUrl, routeId: meta.routeId, device: meta.device, expiresAt: meta.expiresAt, connected: Boolean(this.#connection && this.#trusted(this.#connection)) });
  }

  async start(): Promise<void> {
    return this.#serialize(async () => {
      try {
        this.#stored = await this.#options.store.load();
        if (this.#expired()) { await this.#options.store.clear(); this.#stored = undefined; }
        if (this.#stored) await this.#launch();
      } catch { this.#options.warn?.("Companion is unavailable; desktop operation is unchanged."); }
      this.#emit();
    });
  }

  pair(relayUrl: string): Promise<PairingOffer> {
    return this.#serialize(async () => {
      await this.#stop();
      await this.#forget();
      const offer = createPairingOffer({ relayUrl, now: this.#now(), random: randomBytes, allowLoopback: this.#options.allowLoopback ?? false });
      const value: StoredCompanion = {
        keys: PairingKeys.parse({ version: 1, relayUrl: offer.relayUrl, routeId: offer.routeId, relayToken: offer.relayToken, secret: offer.secret }),
        coreToken: randomBytes(32).toString("hex"),
        metadata: { version: 1, workspaceHash: this.#options.workspaceHash, keyId: randomBytes(16).toString("hex"), state: "offered", relayUrl: offer.relayUrl, routeId: offer.routeId, device: null, expiresAt: offer.expiresAt, handoff: null },
      };
      try {
        await this.#transport(value).createRoute(value.coreToken, value.keys.relayToken);
        await this.#options.store.save(value); this.#stored = value;
        await this.#launch(true); this.#emit(); return offer;
      } catch { this.#stored = undefined; this.#emit(); throw unavailable(); }
    });
  }

  confirm(input: unknown): Promise<CompanionStatus> {
    return this.#serialize(async () => {
      const confirmation = CompanionConfirmRequest.parse(input), value = this.#stored;
      if (!value || this.#expired() || value.metadata.state !== "pending" || value.metadata.routeId !== confirmation.routeId || value.metadata.device?.fingerprint !== confirmation.fingerprint) throw new Error("Companion confirmation changed or expired.");
      await this.#stop();
      if (!confirmation.approved) { await this.#forget(); return this.status(); }
      const paired: StoredCompanion = { ...value, metadata: { ...value.metadata, state: "paired", expiresAt: null } };
      await this.#options.store.save(paired); this.#stored = paired;
      await this.#launch(); this.#emit(); return this.status();
    });
  }

  revoke(expectedRouteId?: string): Promise<CompanionStatus> {
    return this.#serialize(async () => { if (expectedRouteId !== undefined && this.#stored?.metadata.routeId !== expectedRouteId) throw new Error("Companion pairing changed."); await this.#stop(); await this.#forget(); return this.status(); });
  }

  handoff(sessionId: SessionId): Promise<CompanionStatus> {
    return this.#serialize(async () => {
      if (this.#stored?.metadata.state !== "paired" || !this.#options.reader.session(sessionId)) throw new Error("Companion session is unavailable.");
      await this.#stop();
      const value = { ...this.#stored, metadata: { ...this.#stored.metadata, handoff: sessionId } };
      await this.#options.store.save(value); this.#stored = value;
      await this.#launch(); this.#emit(); return this.status();
    });
  }

  maintenance(active: boolean): Promise<void> {
    return this.#serialize(async () => {
      this.#paused = active; await this.#stop();
      if (!active) {
        try { this.#stored = await this.#options.store.load(); if (this.#expired()) { await this.#options.store.clear(); this.#stored = undefined; } if (this.#stored) await this.#launch(); }
        catch { this.#stored = undefined; }
      }
      this.#emit();
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#life?.abort(); this.#connection?.abort.abort();
    await this.#native.catch(() => {}); await this.#stop();
    if (this.#notification) clearTimeout(this.#notification);
  }

  notify(kind: "changed" | "attention" | "failure", sessionId?: SessionId): void {
    if (this.#closed || this.#paused || this.#stored?.metadata.state !== "paired") return;
    if (kind !== "changed") this.#pendingNotice = kind;
    this.#pendingSession = sessionId;
    if (this.#notification) return;
    this.#notification = setTimeout(() => {
      this.#notification = undefined;
      const notice = this.#pendingNotice, session = this.#pendingSession;
      const connection = this.#connection, life = this.#life;
      if (!connection || connection.signal.aborted) return;
      this.#pendingNotice = "changed"; this.#pendingSession = undefined;
      const wakeup = notice === "changed" ? undefined : notice;
      const task = this.#trusted(connection)
        ? this.#send(connection, { type: "changed", sessionId: session ?? null }, wakeup)
        : wakeup ? this.#sendPacket(connection, { kind: "wake", nonce: randomBytes(32).toString("hex") }, wakeup) : Promise.resolve();
      void task.catch(() => {
        if (wakeup && life && this.#life === life && !life.signal.aborted) {
          if (this.#pendingNotice === "changed") { this.#pendingNotice = wakeup; this.#pendingSession = session; }
          this.notify("changed", this.#pendingSession);
        }
        connection.abort.abort();
      });
    }, 250);
    this.#notification.unref();
  }

  #serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#native.then(async () => { if (this.#closed) throw unavailable(); return work(); });
    this.#native = run.catch(() => {}); return run;
  }
  #transport(value: StoredCompanion, phone = false): RelayTransport {
    return new RelayTransport({ relayUrl: value.keys.relayUrl, routeId: value.keys.routeId, authToken: phone ? value.keys.relayToken : value.coreToken, fetch: this.#options.fetch, allowLoopback: this.#options.allowLoopback ?? false });
  }
  async #forget(): Promise<void> {
    const old = this.#stored; this.#stored = undefined;
    if (this.#notification) clearTimeout(this.#notification);
    this.#notification = undefined; this.#pendingNotice = "changed"; this.#pendingSession = undefined; this.#emit();
    await this.#options.store.clear();
    if (old) { try { await this.#transport(old).removeRoute(AbortSignal.timeout(3000)); } catch {} }
  }
  #disconnect(): void {
    const connection = this.#connection; this.#connection = undefined;
    connection?.abort.abort(); connection?.channel?.close(); connection?.handshake?.close(); this.#emit();
  }
  async #stop(): Promise<void> {
    this.#life?.abort(); this.#disconnect(); await this.#loop; this.#life = undefined; this.#loop = undefined;
  }
  async #launch(registered = false): Promise<void> {
    if (!this.#stored || this.#closed || this.#paused) return;
    const life = new AbortController(); this.#life = life;
    // Await initial registration for deterministic native confirmation. Serve starts this asynchronously.
    if (!registered) { try { await this.#register(life.signal); } catch {} }
    if (!this.#closed && !life.signal.aborted) this.#loop = this.#run(life, registered || !life.signal.aborted);
  }
  async #register(signal: AbortSignal): Promise<void> {
    const value = this.#stored; if (!value) throw unavailable();
    await this.#transport(value).createRoute(value.coreToken, value.keys.relayToken, signal);
    if (value.push) await this.#transport(value, true).registerDevice(value.push, signal);
    // A phone may start polling after the old route was dropped. Make reauthentication observable then too.
    await this.#transport(value).send({ kind: "wake", nonce: randomBytes(32).toString("hex") }, signal);
  }
  #newConnection(transport: RelayTransport, life: AbortSignal): Connection {
    this.#disconnect();
    const abort = new AbortController(), connection: Connection = { transport, abort, signal: AbortSignal.any([life, abort.signal]), identified: false, outgoing: Promise.resolve() };
    this.#connection = connection;
    if (this.#pendingNotice !== "changed") this.notify("changed", this.#pendingSession);
    return connection;
  }
  async #run(life: AbortController, registered: boolean): Promise<void> {
    let backoff = 1000;
    while (!life.signal.aborted && this.#stored && !this.#closed) {
      try {
        if (this.#expired()) { await this.#options.store.clear(); this.#stored = undefined; this.#emit(); break; }
        if (!registered) await this.#register(life.signal);
        registered = true;
        const transport = this.#transport(this.#stored);
        let connection = this.#newConnection(transport, life.signal);
        const expiry = this.#stored.metadata.expiresAt;
        const signal = expiry === null ? life.signal : AbortSignal.any([life.signal, AbortSignal.timeout(Math.max(1, expiry - this.#now()))]);
        while (!signal.aborted && !connection.signal.aborted && !this.#closed) {
          const packets = await transport.poll(AbortSignal.any([signal, connection.signal])); backoff = 1000;
          for (const raw of packets) {
            if (life.signal.aborted || this.#expired() || !this.#stored) break;
            const parsed = CompanionPacket.safeParse(raw); if (!parsed.success) continue;
            if (parsed.data.kind === "knock") {
              connection = this.#newConnection(transport, life.signal);
              connection.handshake = new ServerHandshake(this.#stored.keys, randomBytes);
              await this.#sendPacket(connection, { kind: "hello", hello: connection.handshake.hello });
            } else {
              try { await this.#receive(connection, parsed.data); }
              catch { this.#disconnect(); connection = this.#newConnection(transport, life.signal); }
            }
          }
        }
      } catch {}
      this.#disconnect(); registered = false;
      if (life.signal.aborted || this.#closed) break;
      if (this.#expired()) continue;
      try { await delay(backoff, undefined, { signal: life.signal }); } catch {}
      backoff = Math.min(30_000, backoff * 2);
    }
    this.#disconnect();
  }
  async #receive(connection: Connection, packet: CompanionPacket): Promise<void> {
    const value = this.#stored;
    if (!value || connection.signal.aborted || this.#expired()) return;
    if (packet.kind === "phone" && connection.handshake) {
      const handshake = connection.handshake, accepted = handshake.accept(packet.hello); delete connection.handshake;
      if (value.metadata.state === "offered") {
        const scanned: StoredCompanion = { ...value, keys: { ...value.keys, secret: derivePairedSecret(value.keys.secret, value.keys.routeId, handshake.hello.nonce, packet.hello.nonce) }, metadata: { ...value.metadata, state: "scanned", expiresAt: this.#now() + 300_000 } };
        try { await this.#options.store.save(scanned); this.#stored = scanned; }
        catch (error) { accepted.channel.close(); throw error; }
      }
      connection.channel?.close(); connection.channel = accepted.channel;
      await this.#sendPacket(connection, { kind: "finish", finish: accepted.finish }); return;
    }
    if (packet.kind !== "frame" || !connection.channel) return;
    const request = CompanionRequest.parse(connection.channel.open(packet.frame));
    if (request.type === "identify") {
      let current = this.#stored!;
      if (current.metadata.state === "scanned") {
        current = { ...current, metadata: { ...current.metadata, state: "pending", device: { name: request.name, fingerprint: createHash("sha256").update(Buffer.from(current.keys.secret, "hex")).digest("hex").slice(0, 16) } } };
        await this.#options.store.save(current); this.#stored = current;
      }
      if (!current.metadata.device) throw unavailable();
      connection.identified = true; this.#emit();
      await this.#send(connection, { type: "pairing", id: request.id, state: current.metadata.state === "paired" ? "paired" : "pending", device: current.metadata.device });
      if (this.#trusted(connection) && current.metadata.handoff) await this.#send(connection, { type: "handoff", sessionId: current.metadata.handoff });
      return;
    }
    if (request.type === "register_push") {
      if (!this.#trusted(connection)) { await this.#send(connection, { type: "error", id: request.id, code: "not_paired" }); return; }
      const current = { ...this.#stored!, push: request.registration };
      await this.#options.store.save(current); this.#stored = current;
      try { await this.#transport(current, true).registerDevice(request.registration, connection.signal); await this.#send(connection, { type: "registered", id: request.id }); }
      catch { await this.#send(connection, { type: "error", id: request.id, code: "unavailable" }); }
      return;
    }
    const actions = createCompanionActions({ routeId: value.keys.routeId, reader: this.#options.reader, runtime: this.#options.runtime(connection.signal), trusted: () => this.#trusted(connection), desktopHandoff: this.#options.desktopHandoff });
    const reply = await actions.dispatch(request);
    if (request.type === "attach" && request.target === "phone" && reply.type === "accepted" && this.#stored?.metadata.handoff === request.sessionId) {
      const current = { ...this.#stored, metadata: { ...this.#stored.metadata, handoff: null } };
      await this.#options.store.save(current); this.#stored = current;
    }
    await this.#send(connection, reply);
  }
  #send(connection: Connection, reply: CompanionReply, wakeup?: "attention" | "failure"): Promise<void> {
    return this.#enqueue(connection, () => {
      if (!connection.channel) throw unavailable();
      return connection.transport.send({ kind: "frame", frame: connection.channel.seal(CompanionReply.parse(reply)) }, connection.signal, wakeup);
    });
  }
  #sendPacket(connection: Connection, packet: CompanionPacket, wakeup?: "attention" | "failure"): Promise<void> {
    return this.#enqueue(connection, () => connection.transport.send(CompanionPacket.parse(packet), connection.signal, wakeup));
  }
  #enqueue(connection: Connection, send: () => Promise<unknown>): Promise<void> {
    const result = connection.outgoing.then(async () => { if (connection.signal.aborted || this.#closed || connection !== this.#connection) throw unavailable(); await send(); });
    connection.outgoing = result.catch(() => {}); return result;
  }
}
