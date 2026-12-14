import { KeyObject, sign } from "node:crypto";
import { connect, type ClientHttp2Session, type ClientHttp2Stream } from "node:http2";
import { z } from "zod";
import type { Wakeup } from "./server.ts";

export interface PushConfig {
  apns?: { teamId: string; keyId: string; topic: string; privateKey: KeyObject; sandbox?: boolean };
  fcm?: { projectId: string; clientEmail: string; privateKey: KeyObject };
}
export interface PushTransport {
  now?: () => number;
  fetch?: typeof fetch;
  apnsConnect?: (origin: string) => ClientHttp2Session;
}
const failed = () => new Error("Push delivery failed.");
const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function jwt(header: unknown, claims: unknown, key: KeyObject, ec: boolean): string {
  const input = encoded(header) + "." + encoded(claims);
  const signature = sign("sha256", Buffer.from(input), ec ? { key, dsaEncoding: "ieee-p1363" } : key);
  return input + "." + signature.toString("base64url");
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) { await response.body?.cancel(); throw failed(); }
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read(); if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 16_384) { await reader.cancel(); throw failed(); }
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } finally { reader.releaseLock(); }
}

/** Fixed provider endpoints and generic payloads keep session content out of push services. */
export function createPushSender(config: PushConfig, transport: PushTransport = {}): (wakeup: Wakeup, signal: AbortSignal) => Promise<void> {
  try {
    if (config.apns) {
      z.object({ teamId: z.string().regex(/^[A-Z0-9]{10}$/), keyId: z.string().regex(/^[A-Z0-9]{10}$/), topic: z.string().min(1).max(255).regex(/^[a-zA-Z0-9.-]+$/) }).parse(config.apns);
      if (!(config.apns.privateKey instanceof KeyObject) || config.apns.privateKey.type !== "private" || config.apns.privateKey.asymmetricKeyType !== "ec" || config.apns.privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw failed();
    }
    if (config.fcm) {
      z.object({ projectId: z.string().regex(/^[a-z][a-z0-9-]{4,62}$/), clientEmail: z.email().max(254) }).parse(config.fcm);
      if (!(config.fcm.privateKey instanceof KeyObject) || config.fcm.privateKey.type !== "private" || config.fcm.privateKey.asymmetricKeyType !== "rsa" || (config.fcm.privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw failed();
    }
  } catch { throw new Error("Invalid push delivery configuration."); }
  const now = transport.now ?? Date.now, request = transport.fetch ?? fetch, apnsConnect = transport.apnsConnect ?? connect;
  let apnsToken: { value: string; until: number } | undefined, fcmToken: { value: string; until: number } | undefined;

  async function apns(wakeup: Wakeup, signal: AbortSignal): Promise<void> {
    const settings = config.apns!;
    if (!apnsToken || apnsToken.until <= now()) apnsToken = { value: jwt({ alg: "ES256", kid: settings.keyId }, { iss: settings.teamId, iat: Math.floor(now() / 1000) }, settings.privateKey, true), until: now() + 50 * 60_000 };
    const token = apnsToken.value;
    const body = JSON.stringify({ aps: { alert: { title: "Mermaide", body: wakeup.kind === "attention" ? "A session needs your attention." : "A session failed." }, sound: "default" }, routeId: wakeup.routeId });
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) { reject(failed()); return; }
      let session: ClientHttp2Session | undefined, stream: ClientHttp2Stream | undefined, settled = false, status = 0, size = 0;
      const finish = (ok: boolean) => {
        if (settled) return; settled = true; signal.removeEventListener("abort", aborted);
        session?.destroy(); if (ok) resolve(); else reject(failed());
      };
      const aborted = () => finish(false); signal.addEventListener("abort", aborted, { once: true });
      try {
        session = apnsConnect(settings.sandbox ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com");
        session.on("error", aborted);
        stream = session.request({ ":method": "POST", ":path": "/3/device/" + wakeup.registration.token, authorization: "bearer " + token, "apns-topic": settings.topic, "apns-push-type": "alert", "apns-priority": "10", "apns-expiration": "0", "content-type": "application/json" });
        stream.on("response", headers => { status = Number(headers[":status"]); });
        stream.on("data", (chunk: Buffer) => { size += chunk.length; if (size > 8192) finish(false); });
        stream.on("error", aborted); stream.on("aborted", aborted); stream.on("end", () => finish(status === 200)); stream.end(body);
      } catch { finish(false); }
    });
  }

  async function fcm(wakeup: Wakeup, signal: AbortSignal): Promise<void> {
    const settings = config.fcm!;
    if (!fcmToken || fcmToken.until <= now()) {
      const seconds = Math.floor(now() / 1000), assertion = jwt({ alg: "RS256", typ: "JWT" }, { iss: settings.clientEmail, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat: seconds, exp: seconds + 3600 }, settings.privateKey, false);
      const response = await request("https://oauth2.googleapis.com/token", { method: "POST", redirect: "error", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }), signal });
      const token = z.object({ access_token: z.string().min(1).max(8192), token_type: z.literal("Bearer"), expires_in: z.number().int().min(1).max(3600) }).parse(await boundedJson(response));
      fcmToken = { value: token.access_token, until: now() + Math.max(0, token.expires_in - 60) * 1000 };
    }
    const response = await request(`https://fcm.googleapis.com/v1/projects/${settings.projectId}/messages:send`, { method: "POST", redirect: "error", headers: { authorization: "Bearer " + fcmToken.value, "content-type": "application/json" },
      body: JSON.stringify({ message: { token: wakeup.registration.token, notification: { title: "Mermaide", body: wakeup.kind === "attention" ? "A session needs your attention." : "A session failed." }, data: { routeId: wakeup.routeId } } }), signal });
    const ok = response.ok; await response.body?.cancel(); if (!ok) { fcmToken = undefined; throw failed(); }
  }

  return async (wakeup, parentSignal) => {
    if (!(wakeup.registration.platform === "apns" ? config.apns : config.fcm)) throw new Error("Push delivery is not configured.");
    try {
      const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(5000)]); signal.throwIfAborted();
      if (wakeup.registration.platform === "apns") await apns(wakeup, signal); else await fcm(wakeup, signal);
    } catch { throw failed(); }
  };
}
