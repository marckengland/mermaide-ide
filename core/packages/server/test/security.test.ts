// Task 1.6: every request needs the token, the right Host, and no foreign Origin. No CORS, ever.
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { Engine } from "@mermaide/engine";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { openTelemetryStore } from "@mermaide/telemetry";
import { createRequestGuard, createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";

const TOKEN = "k".repeat(43);
const STATUS = { pid: 1, workspace: "/w", workspaceHash: "a".repeat(32), startedAt: "2026-09-26T12:00:00.000Z" };
let app: FastifyInstance | undefined;
let port = 0;

async function start(allowedOrigins?: readonly string[]) {
  const db = openDatabase(":memory:");
  migrate(db);
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db) });
  const { service: catalog, egress } = testCatalog();
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  app = createServer({ engine, version: "1.0.0", token: TOKEN, status: STATUS, secrets: keychain, catalog, telemetry: openTelemetryStore(":memory:"), providers, ...(allowedOrigins ? { allowedOrigins } : {}) });
  port = await listenLoopback(app, 0);
}
afterEach(async () => {
  await app?.close();
  app = undefined;
});

/** A raw request, so tests control every header, including Host (or its absence). */
function send(options: { readonly path: string; readonly method?: string; readonly headers?: Record<string, string>; readonly setHost?: boolean }) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path: options.path, method: options.method ?? "GET", headers: options.headers ?? {}, setHost: options.setHost ?? true },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const bearer = { authorization: `Bearer ${TOKEN}` };

describe("token", () => {
  it("rejects a missing, wrong, or badly formed token with 401 and the error shape", async () => {
    await start();
    for (const headers of [{}, { authorization: `Bearer ${"x".repeat(43)}` }, { authorization: `Bearer ${TOKEN.slice(1)}` }, { authorization: TOKEN }, { authorization: `Basic ${TOKEN}` }]) {
      const response = await send({ path: "/v1/health", headers });
      expect(response.status).toBe(401);
      expect(response.headers["www-authenticate"]).toBe("Bearer");
      expect(JSON.parse(response.body)).toEqual({ error: { code: "unauthorized", message: "Missing or wrong token" } });
    }
  });

  it("accepts the right token, with the scheme in any case", async () => {
    await start();
    expect((await send({ path: "/v1/health", headers: bearer })).status).toBe(200);
    expect((await send({ path: "/v1/health", headers: { authorization: `bearer ${TOKEN}` } })).status).toBe(200);
  });

  it("guards every route: unknown routes, the SSE stream, the OpenAPI document, and Mermaide routes", async () => {
    await start();
    for (const path of ["/v1/nothing", "/v1/event", "/v1/doc", "/mermaide/v1/status", "/"]) {
      expect((await send({ path })).status).toBe(401);
    }
    const status = await send({ path: "/mermaide/v1/status", headers: bearer });
    expect(JSON.parse(status.body)).toEqual({ ...STATUS, version: "1.0.0", protocol: 1 });
  });

  it("refuses to build a guard around a short token", () => {
    expect(() => createRequestGuard({ token: "short" })).toThrow("at least 43 base64url characters");
    expect(() => createRequestGuard({ token: `${"a".repeat(42)}!` })).toThrow();
  });
});

describe("Host", () => {
  it("rejects anything but 127.0.0.1:<port>, even with the right token (DNS rebinding)", async () => {
    await start();
    for (const host of ["localhost:" + String(port), "evil.example:" + String(port), `127.0.0.1:${port + 1}`, "127.0.0.1", `[::1]:${port}`]) {
      const response = await send({ path: "/v1/health", headers: { ...bearer, host } });
      expect(response.status, host).toBe(403);
      expect(JSON.parse(response.body)).toEqual({ error: { code: "forbidden", message: "Host not allowed" } });
    }
    // No Host at all: Node's HTTP server rejects HTTP/1.1 without Host (requireHostHeader) before Fastify sees it.
    expect((await send({ path: "/v1/health", headers: bearer, setHost: false })).status).toBe(400);
  });
});

describe("Origin and CORS", () => {
  it("rejects a cross-origin request and a CORS preflight, and never sends CORS headers", async () => {
    await start();
    const crossSite = await send({ path: "/v1/sessions", headers: { ...bearer, origin: "https://evil.example" } });
    expect(crossSite.status).toBe(403);
    expect(JSON.parse(crossSite.body)).toEqual({ error: { code: "forbidden", message: "Origin not allowed" } });
    const preflight = await send({
      path: "/v1/sessions",
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST", "access-control-request-headers": "authorization" },
    });
    expect(preflight.status).toBe(403);
    for (const response of [crossSite, preflight, await send({ path: "/v1/health", headers: bearer })]) {
      expect(Object.keys(response.headers).filter((name) => name.startsWith("access-control-"))).toEqual([]);
    }
    expect((await send({ path: "/v1/health", headers: { ...bearer, origin: "null" } })).status).toBe(403);
  });

  it("allows an allowlisted Origin", async () => {
    await start(["vscode-file://vscode-app"]);
    expect((await send({ path: "/v1/health", headers: { ...bearer, origin: "vscode-file://vscode-app" } })).status).toBe(200);
    expect((await send({ path: "/v1/health", headers: { ...bearer, origin: "vscode-file://other" } })).status).toBe(403);
  });
});

describe("malformed requests", () => {
  it("a malformed URL still needs the token, and gets the error shape without echoing the path", async () => {
    await start();
    const anonymous = await send({ path: "/%zz%secret" });
    expect(anonymous.status).toBe(401);
    expect(anonymous.body).not.toContain("secret");
    const authed = await send({ path: "/%zz%secret", headers: bearer });
    expect(authed.status).toBe(400);
    expect(JSON.parse(authed.body)).toEqual({ error: { code: "bad_request", message: "Malformed request" } });
  });
});
