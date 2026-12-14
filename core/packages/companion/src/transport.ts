import { z } from "zod";
import { hex32, MAX_FRAME_BYTES } from "./schemas.ts";
import { validateRelayUrl } from "./pairing.ts";

export type RelayErrorCode = "denied" | "expired" | "busy" | "network" | "invalid" | "cancelled";
const errors: Record<RelayErrorCode, string> = { denied: "Companion relay access denied.", expired: "Companion relay route unavailable or expired.", busy: "Companion relay is busy.", network: "Companion relay request failed.", invalid: "Invalid companion relay response.", cancelled: "Companion relay request cancelled." };
export class RelayError extends Error {
  readonly code: RelayErrorCode;
  constructor(code: RelayErrorCode) { super(errors[code]); this.name = "RelayError"; this.code = code; }
}
export interface RelayTransportOptions {
  relayUrl: string;
  routeId: string;
  authToken: string;
  fetch: typeof globalThis.fetch;
  allowLoopback?: boolean;
}

/** Both clients inject a streaming fetch implementation; Core injects audited egress. */
export class RelayTransport {
  #origin: string;
  #routeId: string;
  #token: string;
  #fetcher: typeof globalThis.fetch;

  constructor(options: RelayTransportOptions) {
    this.#origin = validateRelayUrl(options.relayUrl, options.allowLoopback);
    this.#routeId = hex32.parse(options.routeId); this.#token = hex32.parse(options.authToken); this.#fetcher = options.fetch;
  }

  async createRoute(coreToken: string, phoneToken: string, signal?: AbortSignal): Promise<void> {
    const result = await this.#request("POST", "/v1/routes", { routeId: this.#routeId, coreToken: hex32.parse(coreToken), phoneToken: hex32.parse(phoneToken) }, signal);
    if (!z.object({ routeId: z.literal(this.#routeId) }).strict().safeParse(result).success) throw new RelayError("invalid");
  }
  async removeRoute(signal?: AbortSignal): Promise<void> { await this.#request("DELETE", this.#path(), undefined, signal); }
  async registerDevice(device: { platform: "apns" | "fcm"; token: string }, signal?: AbortSignal): Promise<void> { await this.#request("PUT", this.#path() + "/push", device, signal); }
  async send(packet: unknown, signal?: AbortSignal, wakeup?: "attention" | "failure"): Promise<string> {
    const result = z.object({ queued: z.literal(true), push: z.enum(["none", "unconfigured", "sent", "failed", "throttled"]) }).strict().safeParse(await this.#request("POST", this.#path() + "/frames", { packet, ...(wakeup ? { wakeup } : {}) }, signal));
    if (!result.success) throw new RelayError("invalid"); return result.data.push;
  }
  async poll(signal?: AbortSignal): Promise<unknown[]> {
    const result = z.object({ packets: z.array(z.unknown()).max(32) }).strict().safeParse(await this.#request("GET", this.#path() + "/frames?waitMs=25000", undefined, signal));
    if (!result.success) throw new RelayError("invalid"); return result.data.packets;
  }
  #path(): string { return "/v1/routes/" + this.#routeId; }

  async #request(method: string, path: string, body: unknown, parent?: AbortSignal): Promise<unknown> {
    const controller = new AbortController(), abort = () => controller.abort();
    parent?.addEventListener("abort", abort, { once: true }); if (parent?.aborted) abort();
    const timeout = setTimeout(abort, 30_000);
    try {
      if (controller.signal.aborted) throw new RelayError("cancelled");
      const json = body === undefined ? undefined : JSON.stringify(body);
      if (json !== undefined && new TextEncoder().encode(json).length > MAX_FRAME_BYTES + 1024) throw new RelayError("invalid");
      const response = await this.#fetcher(this.#origin + path, { method, redirect: "error", signal: controller.signal,
        headers: { authorization: "Bearer " + this.#token, ...(json === undefined ? {} : { "content-type": "application/json" }) }, ...(json === undefined ? {} : { body: json }) });
      if (response.redirected || response.url && new URL(response.url).origin !== this.#origin) { await response.body?.cancel(); throw new RelayError("invalid"); }
      if (!response.ok) {
        await response.body?.cancel();
        throw new RelayError(response.status === 403 ? "denied" : response.status === 404 ? "expired" : response.status === 429 || response.status === 409 ? "busy" : "network");
      }
      if (response.status === 204) { await response.body?.cancel(); return undefined; }
      if (!response.body || Number(response.headers.get("content-length") ?? 0) > 300_000) { await response.body?.cancel(); throw new RelayError("invalid"); }
      const reader = response.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true }); let text = "", bytes = 0;
      try {
        for (;;) {
          const value = await reader.read(); if (value.done) break;
          bytes += value.value.byteLength;
          if (bytes > 300_000) { await reader.cancel(); throw new RelayError("invalid"); }
          text += decoder.decode(value.value, { stream: true });
        }
        text += decoder.decode(); return JSON.parse(text) as unknown;
      } finally { reader.releaseLock(); }
    } catch (error) {
      if (parent?.aborted) throw new RelayError("cancelled");
      if (error instanceof RelayError) throw error;
      throw new RelayError(controller.signal.aborted ? "network" : "invalid");
    } finally { clearTimeout(timeout); parent?.removeEventListener("abort", abort); }
  }
}
