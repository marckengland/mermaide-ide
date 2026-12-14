import { generateKeyPairSync, verify } from "node:crypto";
import { createServer as httpServer } from "node:http";
import { connect, createServer as h2Server, type IncomingHttpHeaders } from "node:http2";
import { afterEach, describe, expect, it } from "vitest";
import { createPushSender } from "../src/push.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });
const routeId = "c".repeat(64), deviceToken = "a".repeat(64), now = 1_794_000_000_000;
const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });

describe("generic companion push adapters", () => {
  it("sends a signed APNs HTTP/2 alert with no session content", async () => {
    const requests: { headers: IncomingHttpHeaders; body: string }[] = [];
    const server = h2Server(); server.on("stream", (stream, headers) => {
      let body = ""; stream.on("data", chunk => { body += chunk.toString(); });
      stream.on("end", () => { requests.push({ headers, body }); stream.respond({ ":status": 200 }); stream.end(); });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("No fixture address");
    const sender = createPushSender({ apns: { teamId: "TEAM123456", keyId: "KEY1234567", topic: "org.mermaide.companion", privateKey: ec.privateKey } }, {
      now: () => now,
      apnsConnect: origin => { expect(origin).toBe("https://api.push.apple.com"); return connect(`http://127.0.0.1:${address.port}`); },
    });
    await sender({ routeId, kind: "attention", registration: { platform: "apns", token: deviceToken } }, new AbortController().signal);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.headers[":method"]).toBe("POST");
    expect(request.headers[":path"]).toBe("/3/device/" + deviceToken);
    expect(request.headers["apns-topic"]).toBe("org.mermaide.companion");
    expect(request.headers["apns-push-type"]).toBe("alert");
    expect(JSON.parse(request.body)).toEqual({ aps: { alert: { title: "Mermaide", body: "A session needs your attention." }, sound: "default" }, routeId });
    const jwt = String(request.headers.authorization).replace(/^bearer /, "").split(".");
    expect(JSON.parse(Buffer.from(jwt[0]!, "base64url").toString())).toEqual({ alg: "ES256", kid: "KEY1234567" });
    expect(JSON.parse(Buffer.from(jwt[1]!, "base64url").toString())).toEqual({ iss: "TEAM123456", iat: 1_794_000_000 });
    expect(verify("sha256", Buffer.from(jwt[0] + "." + jwt[1]), { key: ec.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(jwt[2]!, "base64url"))).toBe(true);
  });

  it("exchanges a signed service assertion and reuses the bounded OAuth token for FCM", async () => {
    const requests: { url: string; authorization: string | undefined; body: string }[] = [];
    const server = httpServer((request, response) => {
      let body = ""; request.on("data", chunk => { body += chunk.toString(); }); request.on("end", () => {
        requests.push({ url: request.url!, authorization: request.headers.authorization, body });
        response.writeHead(200, { "content-type": "application/json" });
        response.end(request.url === "/token" ? JSON.stringify({ access_token: "fake-oauth-token", token_type: "Bearer", expires_in: 3600 }) : JSON.stringify({ name: "projects/fixture-project/messages/1" }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("No fixture address");
    const sender = createPushSender({ fcm: { projectId: "fixture-project", clientEmail: "push@fixture-project.iam.gserviceaccount.com", privateKey: rsa.privateKey } }, {
      now: () => now,
      fetch: async (input, init) => { const url = new URL(String(input)); expect(["https://oauth2.googleapis.com", "https://fcm.googleapis.com"]).toContain(url.origin); return fetch(`http://127.0.0.1:${address.port}${url.pathname}`, init); },
    });
    for (let index = 0; index < 2; index++) await sender({ routeId, kind: "failure", registration: { platform: "fcm", token: "fake-device-token-0001" } }, new AbortController().signal);
    expect(requests.map(request => request.url)).toEqual(["/token", "/v1/projects/fixture-project/messages:send", "/v1/projects/fixture-project/messages:send"]);
    const form = new URLSearchParams(requests[0]!.body), jwt = form.get("assertion")!.split(".");
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(JSON.parse(Buffer.from(jwt[1]!, "base64url").toString())).toEqual({ iss: "push@fixture-project.iam.gserviceaccount.com", scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat: 1_794_000_000, exp: 1_794_003_600 });
    expect(verify("sha256", Buffer.from(jwt[0] + "." + jwt[1]), rsa.publicKey, Buffer.from(jwt[2]!, "base64url"))).toBe(true);
    expect(requests[1]!.authorization).toBe("Bearer fake-oauth-token");
    expect(JSON.parse(requests[1]!.body)).toEqual({ message: { token: "fake-device-token-0001", notification: { title: "Mermaide", body: "A session failed." }, data: { routeId } } });
  });

  it("refuses missing configuration and hides rejected provider response content", async () => {
    const unavailable = createPushSender({});
    await expect(unavailable({ routeId, kind: "failure", registration: { platform: "fcm", token: "fake-device-token-0001" } }, new AbortController().signal)).rejects.toThrow("Push delivery is not configured.");
    const sender = createPushSender({ fcm: { projectId: "fixture-project", clientEmail: "push@fixture-project.iam.gserviceaccount.com", privateKey: rsa.privateKey } }, {
      fetch: async () => new Response("private credential-bearing diagnostic", { status: 403 }),
    });
    await expect(sender({ routeId, kind: "failure", registration: { platform: "fcm", token: "fake-device-token-0001" } }, new AbortController().signal)).rejects.toThrow(/^Push delivery failed\.$/);
  });
});
