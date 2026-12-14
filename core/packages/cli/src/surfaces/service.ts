import { createHash } from "node:crypto";
import type { Egress } from "@mermaide/egress";
import type { Keychain } from "@mermaide/keychain";
import { SurfaceStore, type SurfaceConfig } from "./store.ts";
import { SurfaceRuntime, type SurfaceCore } from "./runtime.ts";
import { SurfaceTransport } from "./transport.ts";
interface Options {
  store: SurfaceStore; signal: AbortSignal; secrets: Pick<Keychain, "get">; core: (signal: AbortSignal) => SurfaceCore;
  network: Pick<Egress, "fetch" | "webSocket">; redact: (text: string) => string; remember: (name: string, value: string) => void;
  warn: (message: string) => void; active?: () => boolean;
}
interface Entry { config: SurfaceConfig; owner: AbortController; runtime: SurfaceRuntime; run: Promise<void> }
/** Daemon-owned adapter lifecycle. It never starts a Core or retries an uncertain Core mutation. */
export class MessagingService {
  readonly #o: Options;
  readonly #entries = new Map<string, Entry>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #loading = false;
  #polling = false;
  #closed = false;
  #warned = 0;
  constructor(options: Options) { this.#o = options; }
  get busy() { return [...this.#entries.values()].some(e => e.runtime.busy); }
  #warn() { if (Date.now() - this.#warned < 60_000) return; this.#warned = Date.now(); this.#o.warn("Messaging surfaces are unavailable. Check private configuration, credentials, scopes and network settings. Session work remains in Core."); }
  #active() { return !this.#closed && !this.#o.signal.aborted && (this.#o.active?.() ?? true); }
  async #secret(name: string) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped: (() => void) | undefined;
    try {
      const result = await Promise.race([this.#o.secrets.get(name), new Promise<never>((_, reject) => {
        stopped = () => reject(new Error("Messaging setup cancelled.")); timer = setTimeout(stopped, 10_000);
        if (this.#o.signal.aborted) stopped(); else this.#o.signal.addEventListener("abort", stopped, { once: true });
      })]);
      if (!result.ok || !result.value) throw new Error("Messaging credential is unavailable.");
      this.#o.remember(name, result.value); return result.value;
    } finally { clearTimeout(timer); if (stopped) this.#o.signal.removeEventListener("abort", stopped); }
  }
  async refresh() {
    let desired: SurfaceConfig[] = []; try { if (this.#active()) desired = this.#o.store.config(); } catch { this.#warn(); }
    const retiring: Promise<unknown>[] = [];
    // Revocation is checked even while an unrelated keychain prompt or poll is pending.
    for (const [id, entry] of this.#entries) if (!desired.some(c => c.id === id)) {
      this.#entries.delete(id); entry.owner.abort(); retiring.push(entry.runtime.close(), entry.run);
    }
    await Promise.allSettled(retiring);
    if (this.#loading || !this.#active()) return;
    this.#loading = true;
    try {
      for (const config of desired) {
        if (this.#entries.has(config.id) || !this.#active() || !this.#o.store.current(config)) continue;
        try {
          const token = await this.#secret(config.tokenRef), appToken = config.appTokenRef ? await this.#secret(config.appTokenRef) : undefined;
          if (!this.#active() || !this.#o.store.current(config)) continue;
          const authority = createHash("sha256").update(JSON.stringify([config.id, token, appToken ?? null])).digest("hex");
          const owner = new AbortController(), signal = AbortSignal.any([owner.signal, this.#o.signal]);
          const current = () => this.#active() && !signal.aborted && this.#o.store.current(config);
          let transport: SurfaceTransport;
          const runtime = new SurfaceRuntime({ config, authority, store: this.#o.store, core: this.#o.core(signal), redact: this.#o.redact, send: (room, message) => transport.send(room, message) });
          transport = new SurfaceTransport({ config, token, ...(appToken ? { appToken } : {}), signal, network: this.#o.network, current,
            receive: input => current() ? runtime.receive(input) : Promise.resolve(),
            offset: () => { const state = this.#o.store.state(); return state.telegramAuthority === authority ? state.telegramOffset : 0; },
            saveOffset: value => { if (!current()) return; const state = this.#o.store.state(); state.telegramAuthority = authority; state.telegramOffset = value; this.#o.store.save(state); }, warn: () => this.#warn() });
          const run = transport.run(); this.#entries.set(config.id, { config, owner, runtime, run });
        } catch { this.#warn(); }
      }
    } finally { this.#loading = false; }
  }
  async poll() {
    if (this.#polling || !this.#active()) return; this.#polling = true;
    try { const results = await Promise.allSettled([...this.#entries.values()].map(e => e.runtime.tick())); if (results.some(r => r.status === "rejected")) this.#warn(); }
    finally { this.#polling = false; }
  }
  start() {
    if (this.#timer || !this.#active()) return;
    const cycle = () => { void this.refresh().catch(() => this.#warn()); void this.poll().catch(() => this.#warn()); };
    this.#timer = setInterval(cycle, 1000); this.#timer.unref(); cycle();
  }
  async close() {
    this.#closed = true; clearInterval(this.#timer); const entries = [...this.#entries.values()]; this.#entries.clear();
    for (const e of entries) e.owner.abort(); await Promise.allSettled(entries.flatMap(e => [e.runtime.close(), e.run]));
  }
}
