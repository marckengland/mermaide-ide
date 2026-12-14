import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type RequestListener, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Agent } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import { Egress, EgressBlockedError, isLoopback, type EgressRecord } from "../src/index.ts";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-egress-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  return typeof address === "object" && address ? address.port : 0;
}

/** A target server that records what it was sent. */
async function target() {
  const seen: { url: string; body: string; headers: Record<string, unknown> }[] = [];
  const server = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      seen.push({ url: req.url ?? "", body, headers: req.headers });
      res.writeHead(200, { "content-type": "text/plain" }).end("hello from target");
    });
  });
  return { port: await listen(server), seen };
}

/** A forward proxy (plain HTTP requests and CONNECT tunnels) that records the hosts it served. */
async function proxy() {
  const hosts: string[] = [];
  const tunnels = new Set<Socket>();
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "");
    hosts.push(url.host);
    const upstream = httpRequest({ host: url.hostname, port: url.port, path: url.pathname + url.search, method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    req.pipe(upstream);
  });
  server.on("connect", (req, socket: Socket, head) => {
    tunnels.add(socket);
    hosts.push(req.url ?? "");
    const [host = "", port = "443"] = (req.url ?? "").split(":");
    const upstream = connect(Number(port), host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  cleanups.push(() => {
    for (const socket of tunnels) socket.destroy();
  });
  return { url: `http://127.0.0.1:${await listen(server)}`, hosts };
}

const readLog = (path: string): EgressRecord[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as EgressRecord);

function egress(options: Partial<ConstructorParameters<typeof Egress>[0]> = {}) {
  const auditLog = join(tempDir(), "audit", "egress.jsonl");
  const instance = new Egress({ auditLog, proxy: { noProxy: "" }, ...options });
  cleanups.push(() => instance.close());
  return { egress: instance, auditLog };
}

describe("audit log", () => {
  it("records host, method, purpose, session, status, and byte counts, and never the body or query", async () => {
    const server = await target();
    const { egress: net, auditLog } = egress();
    const response = await net.fetch(`http://127.0.0.1:${server.port}/v1/chat?key=sk-secret-in-query`, {
      purpose: "model:openai",
      sessionId: "ses_1",
      method: "POST",
      headers: { authorization: "Bearer sk-secret-header", "content-type": "application/json" },
      body: JSON.stringify({ prompt: "top secret prompt" }),
    });
    expect(await response.text()).toBe("hello from target");
    expect(server.seen[0]?.body).toBe('{"prompt":"top secret prompt"}');
    const log = readFileSync(auditLog, "utf8");
    expect(log).not.toMatch(/secret|prompt|chat/);
    expect(readLog(auditLog)).toEqual([
      {
        at: expect.any(String),
        host: `127.0.0.1:${server.port}`,
        method: "POST",
        purpose: "model:openai",
        sessionId: "ses_1",
        status: 200,
        bytesOut: 30,
        bytesIn: 17,
        durationMs: expect.any(Number),
        outcome: "ok",
      },
    ]);
  });

  it("logs a failed connection as an error, and a cancelled body as aborted", async () => {
    const { egress: net, auditLog } = egress();
    const closed = createHttpServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const address = closed.address();
    const closedPort = typeof address === "object" && address ? address.port : 0;
    await new Promise((resolve) => closed.close(resolve));
    await expect(net.fetch(`http://127.0.0.1:${closedPort}/`, { purpose: "web" })).rejects.toThrow();
    const server = await target();
    const response = await net.fetch(`http://127.0.0.1:${server.port}/`, { purpose: "web" });
    await response.body?.cancel();
    expect(readLog(auditLog).map((record) => [record.outcome, record.status])).toEqual([
      ["error", null],
      ["aborted", 200],
    ]);
    expect(readLog(auditLog)[0]?.error).toMatch(/ECONNREFUSED/);
  });
});

describe("proxy", () => {
  it("sends requests through HTTP_PROXY, and NO_PROXY hosts go direct", async () => {
    const server = await target();
    const forward = await proxy();
    const { egress: viaProxy } = egress({ proxy: { httpProxy: forward.url, noProxy: "" } });
    expect(await (await viaProxy.fetch(`http://127.0.0.1:${server.port}/a`, { purpose: "registry" })).text()).toBe("hello from target");
    expect(forward.hosts).toEqual([`127.0.0.1:${server.port}`]);

    const { egress: bypass } = egress({ proxy: { httpProxy: forward.url, noProxy: "127.0.0.1" } });
    await (await bypass.fetch(`http://127.0.0.1:${server.port}/b`, { purpose: "registry" })).text();
    expect(forward.hosts).toHaveLength(1);
  });

  it("reads HTTPS_PROXY for https URLs and trusts extra CA files, through a CONNECT tunnel", async () => {
    const tls = createHttpsServer({ key: readFileSync(join(fixtures, "server.key")), cert: readFileSync(join(fixtures, "server.pem")) }, (_req, res) => res.end("secure hello"));
    const port = await listen(tls as unknown as Server);
    const forward = await proxy();

    const { egress: untrusted } = egress({ proxy: { httpsProxy: forward.url, noProxy: "" } });
    await expect(untrusted.fetch(`https://localhost:${port}/`, { purpose: "web" })).rejects.toThrow();

    const { egress: trusted } = egress({ proxy: { httpsProxy: forward.url, noProxy: "" }, caFiles: [join(fixtures, "ca.pem")] });
    expect(await (await trusted.fetch(`https://localhost:${port}/`, { purpose: "web" })).text()).toBe("secure hello");
    expect(forward.hosts).toContain(`localhost:${port}`);

    const { egress: direct } = egress({ caFiles: [join(fixtures, "ca.pem")] });
    expect(await (await direct.fetch(`https://127.0.0.1:${port}/`, { purpose: "web" })).text()).toBe("secure hello");
  });
});

describe("local-only mode", () => {
  it("blocks non-loopback hosts before any connection, allows loopback and the allowlist, and logs the block", async () => {
    const server = await target();
    const { egress: net, auditLog } = egress({ localOnly: true, allowHosts: ["gpu.lan"] });
    await expect(net.fetch("https://api.openai.com/v1/models", { purpose: "model:openai" })).rejects.toBeInstanceOf(EgressBlockedError);
    expect(await (await net.fetch(`http://127.0.0.1:${server.port}/`, { purpose: "model:ollama" })).text()).toBe("hello from target");
    expect(await (await net.fetch(`http://localhost:${server.port}/`, { purpose: "model:ollama" })).text()).toBe("hello from target");
    expect(net.allows("gpu.lan")).toBe(true);
    expect(net.allows("GPU.LAN")).toBe(true);
    expect(net.allows("10.0.0.5")).toBe(false);
    expect(readLog(auditLog).map((record) => [record.host, record.outcome])).toEqual([
      ["api.openai.com", "blocked"],
      [`127.0.0.1:${server.port}`, "ok"],
      [`localhost:${server.port}`, "ok"],
    ]);
  });

  /** A dispatcher that sends every host to a local server, so a "remote" name works offline. */
  function everyHostTo(port: number): Agent {
    const agent = new Agent({
      connect: (_options, callback) => {
        const socket = connect(port, "127.0.0.1");
        socket.once("connect", () => callback(null, socket));
        socket.once("error", (error) => callback(error, null));
      },
    });
    // Egress.close() closes it.
    return agent;
  }

  it("turns on and off while running: the next request to a remote host is blocked at once (task 4.9)", async () => {
    const server = await target();
    const { egress: net, auditLog } = egress({ dispatcher: everyHostTo(server.port) });
    const remote = `http://models.example.test:${server.port}/v1/models`;
    expect(await (await net.fetch(remote, { purpose: "model:openai" })).text()).toBe("hello from target");
    expect(net.setNetworkMode({ localOnly: true, allowHosts: [" GPU.lan ", "gpu.lan", "[::2]"] })).toEqual({ cut: 0 });
    expect(net.localOnly).toBe(true);
    expect(net.allowHosts).toEqual(["gpu.lan", "::2"]);
    await expect(net.fetch(remote, { purpose: "model:openai" })).rejects.toBeInstanceOf(EgressBlockedError);
    expect(await (await net.fetch(`http://127.0.0.1:${server.port}/`, { purpose: "model:ollama" })).text()).toBe("hello from target");
    net.setNetworkMode({ localOnly: true, allowHosts: ["models.example.test"] });
    expect(await (await net.fetch(remote, { purpose: "model:openai" })).text()).toBe("hello from target");
    net.setNetworkMode({ localOnly: false, allowHosts: [] });
    expect(await (await net.fetch(`http://other.example.test:${server.port}/`, { purpose: "web" })).text()).toBe("hello from target");
    expect(server.seen).toHaveLength(4);
    expect(readLog(auditLog).map((record) => [record.host.split(":")[0], record.outcome])).toEqual([
      ["models.example.test", "ok"],
      ["models.example.test", "blocked"],
      ["127.0.0.1", "ok"],
      ["models.example.test", "ok"],
      ["other.example.test", "ok"],
    ]);
  });

  it("cuts a request still streaming to a host it now blocks, and leaves loopback ones alone", async () => {
    const streams: ServerResponse[] = [];
    const slow = createHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("first ");
      streams.push(res);
    });
    const port = await listen(slow);
    const { egress: net, auditLog } = egress({ dispatcher: everyHostTo(port) });
    const remote = await net.fetch(`http://stream.example.test:${port}/`, { purpose: "model:openai", sessionId: "ses_1" });
    const local = await net.fetch(`http://localhost:${port}/`, { purpose: "model:ollama" });
    const reader = remote.body?.getReader();
    expect(new TextDecoder().decode((await reader?.read())?.value)).toBe("first ");
    expect(net.setNetworkMode({ localOnly: true, allowHosts: [] })).toEqual({ cut: 1 });
    await expect(reader?.read()).rejects.toThrow();
    for (const res of streams) res.end("rest");
    expect(await local.text()).toBe("first rest");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(readLog(auditLog).map((record) => [record.host.split(":")[0], record.outcome, record.sessionId])).toEqual(
      expect.arrayContaining([
        ["stream.example.test", "blocked", "ses_1"],
        ["localhost", "ok", null],
      ]),
    );
  });

  it("recognizes loopback in its spellings and nothing else", () => {
    for (const host of ["localhost", "LOCALHOST", "app.localhost", "127.0.0.1", "127.8.9.10", "::1", "[::1]", "::ffff:127.0.0.1"]) expect(isLoopback(host), host).toBe(true);
    for (const host of ["128.0.0.1", "localhost.evil.com", "0.0.0.0", "::", "example.com", "10.0.0.1"]) expect(isLoopback(host), host).toBe(false);
  });
});

describe("redirect policy", () => {
  function setup(handler: RequestListener, options: Partial<ConstructorParameters<typeof Egress>[0]> = {}) {
    const server = createHttpServer(handler);
    return listen(server).then((port) => {
      const dispatcher = new Agent({
        connect: (_options, callback) => {
          const socket = connect(port, "127.0.0.1");
          socket.once("connect", () => callback(null, socket));
          socket.once("error", (error) => callback(error, null));
        },
      });
      return { ...egress({ ...options, dispatcher }), url: "http://localhost:" + port };
    });
  }

  it.each(["localhost", "allowed.test"])("blocks a redirect from %s before the destination receives a request", async (host) => {
    const seen: string[] = [];
    const { egress: net, auditLog, url } = await setup((req, res) => {
      seen.push(req.headers.host ?? "");
      if (req.url === "/") res.writeHead(302, { location: "http://blocked.test/secret" }).end();
      else res.end("escaped");
    }, { localOnly: true, allowHosts: ["allowed.test"] });
    await expect(net.fetch(url.replace("localhost", host), { purpose: "test" })).rejects.toBeInstanceOf(EgressBlockedError);
    expect(seen).toHaveLength(1);
    expect(readLog(auditLog).map((r) => [r.host.split(":")[0], r.outcome])).toEqual([[host, "ok"], ["blocked.test", "blocked"]]);
  });

  it("audits relative and cross-origin allowed hops and strips credentials", async () => {
    const seen: { auth: string | undefined; cookie: string | undefined }[] = [];
    const { egress: net, auditLog, url } = await setup((req, res) => {
      if (req.url === "/") res.writeHead(302, { location: "/relative" }).end();
      else if (req.url === "/relative") res.writeHead(302, { location: "http://allowed.test/final" }).end();
      else {
        seen.push({ auth: req.headers.authorization, cookie: req.headers.cookie });
        res.end("done");
      }
    }, { localOnly: true, allowHosts: ["allowed.test"] });
    const response = await net.fetch(url, { purpose: "test", headers: { authorization: "Bearer secret", cookie: "secret=1" } });
    expect(await response.text()).toBe("done");
    expect(seen).toEqual([{ auth: undefined, cookie: undefined }]);
    expect(readLog(auditLog).map((r) => [r.status, r.outcome])).toEqual([[302, "ok"], [302, "ok"], [200, "ok"]]);
  });

  it.each([
    [301, "POST", "GET", ""], [302, "POST", "GET", ""], [303, "PUT", "GET", ""],
    [307, "POST", "POST", "payload"], [308, "PUT", "PUT", "payload"],
  ])("preserves HTTP method/body rules for %s", async (status, method, expectedMethod, expectedBody) => {
    const seen: { method: string | undefined; body: string; contentType: string | undefined }[] = [];
    const { egress: net, url } = await setup((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += String(chunk); });
      req.on("end", () => {
        if (req.url === "/") res.writeHead(Number(status), { location: "/final" }).end();
        else { seen.push({ method: req.method, body, contentType: req.headers["content-type"] }); res.end("done"); }
      });
    });
    await (await net.fetch(url, { purpose: "test", method: String(method), body: "payload", headers: { "content-type": "text/plain" } })).text();
    expect(seen).toEqual([{ method: expectedMethod, body: expectedBody, contentType: expectedBody ? "text/plain" : undefined }]);
  });

  it("bounds a redirect loop", async () => {
    let requests = 0;
    const { egress: net, url } = await setup((_req, res) => { requests++; res.writeHead(302, { location: "/" }).end(); });
    await expect(net.fetch(url, { purpose: "test" })).rejects.toThrow();
    expect(requests).toBeLessThanOrEqual(21);
  });

  it.each(["manual", "error"] as const)("honors redirect mode %s without contacting the target", async (redirect) => {
    let requests = 0;
    const { egress: net, url } = await setup((_req, res) => { requests++; res.writeHead(302, { location: "http://other.test/" }).end(); });
    if (redirect === "error") await expect(net.fetch(url, { purpose: "test", redirect })).rejects.toThrow();
    else {
      const response = await net.fetch(url, { purpose: "test", redirect });
      expect(response.status).toBe(302);
      await response.body?.cancel();
    }
    expect(requests).toBe(1);
  });

  it("watches the redirected streaming host when network mode changes", async () => {
    let stream: ServerResponse | undefined;
    const { egress: net, auditLog, url } = await setup((req, res) => {
      if (req.url === "/") res.writeHead(302, { location: "http://stream.test/final" }).end();
      else { stream = res; res.writeHead(200); res.write("first"); }
    });
    const response = await net.fetch(url, { purpose: "test" });
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
    expect(net.setNetworkMode({ localOnly: true, allowHosts: [] })).toEqual({ cut: 1 });
    await expect(reader.read()).rejects.toThrow();
    stream?.end();
    expect(readLog(auditLog).map((r) => [r.host.split(":")[0], r.outcome])).toEqual([["localhost", "ok"], ["stream.test", "blocked"]]);
  });

  it("honors redirect referrer policy without restoring previously stripped information", async () => {
    const seen: (string | undefined)[] = [];
    const { egress: net, url } = await setup((req, res) => {
      seen.push(req.headers.referer);
      if (req.url === "/") res.writeHead(302, { location: "http://other.test/middle", "referrer-policy": "origin" }).end();
      else if (req.url === "/middle") res.writeHead(302, { location: "http://third.test/last", "referrer-policy": "unsafe-url" }).end();
      else if (req.url === "/last") res.writeHead(302, { location: "/final", "referrer-policy": "junk, origin, no-referrer" }).end();
      else res.end("done");
    });
    const origin = new URL(url).origin + "/";
    await (await net.fetch(url, { purpose: "test", referrer: origin + "private?secret=1", referrerPolicy: "unsafe-url" })).text();
    expect(seen).toEqual([origin + "private?secret=1", origin, origin, undefined]);
  });

  it.each([
    ["no-referrer", undefined],
    ["same-origin", undefined],
    ["origin", "https://source.test/"],
    ["strict-origin", undefined],
    ["origin-when-cross-origin", "https://source.test/"],
    ["strict-origin-when-cross-origin", undefined],
    ["no-referrer-when-downgrade", undefined],
    ["unsafe-url", "https://source.test/private?q=1"],
  ] as const)("preserves the %s policy for an HTTPS referrer on an untrusted HTTP destination", async (referrerPolicy, expected) => {
    let seen: string | undefined;
    const { egress: net, url } = await setup((req, res) => { seen = req.headers.referer; res.end("done"); });
    await (await net.fetch(url.replace("localhost", "destination.test"), {
      purpose: "test", referrer: "https://source.test/private?q=1#fragment", referrerPolicy,
    })).text();
    expect(seen).toBe(expected);
  });

  it("keeps credentials on a same-origin redirect", async () => {
    let authorization: string | undefined;
    const { egress: net, url } = await setup((req, res) => {
      if (req.url === "/") res.writeHead(302, { location: "/final" }).end();
      else { authorization = req.headers.authorization; res.end("done"); }
    });
    await (await net.fetch(url, { purpose: "test", headers: { authorization: "Bearer retained" } })).text();
    expect(authorization).toBe("Bearer retained");
  });

  it.each(["ftp://other.test/file", "http://user:secret@other.test/", "http://["])("rejects an invalid redirect destination without logging credentials: %s", async (location) => {
    let requests = 0;
    const { egress: net, auditLog, url } = await setup((_req, res) => { requests++; res.writeHead(302, { location }).end(); });
    await expect(net.fetch(url, { purpose: "test" })).rejects.toThrow();
    expect(requests).toBe(1);
    expect(readFileSync(auditLog, "utf8")).not.toContain("secret");
    expect(readLog(auditLog).map((r) => [r.status, r.outcome])).toEqual([[302, "error"]]);
  });

  it("applies a network-mode change between hops", async () => {
    let net: Egress;
    const seen: string[] = [];
    const result = await setup((req, res) => {
      seen.push(req.url ?? "");
      net.setNetworkMode({ localOnly: true, allowHosts: [] });
      res.writeHead(302, { location: "http://blocked.test/final" }).end();
    });
    net = result.egress;
    await expect(net.fetch(result.url, { purpose: "test" })).rejects.toBeInstanceOf(EgressBlockedError);
    expect(seen).toEqual(["/"]);
  });
});

describe("only Egress reaches the network", () => {
  it("no Core package outside egress imports undici, http(s).request, or calls the global fetch", () => {
    const packages = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    // The typed client talks to the Core itself over loopback; it runs in the IDE and CLI, not in the Core.
    const exempt = new Set(["egress", "protocol/src/client.ts"]);
    const problems: string[] = [];
    const walk = (dir: string, rel: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        const relative = `${rel}/${entry.name}`;
        if (entry.isDirectory()) {
          if (entry.name !== "node_modules" && entry.name !== "test") walk(path, relative);
          continue;
        }
        if (!entry.name.endsWith(".ts") || [...exempt].some((prefix) => relative.slice(1).startsWith(prefix))) continue;
        const text = readFileSync(path, "utf8");
        // A bare `fetch(` is the global one; `egress.fetch(` is the allowed path.
        if (/from ["'](undici|node:https?|https?)["']|(?<![.\w])fetch\(|new WebSocket\(/.test(text)) problems.push(relative.slice(1));
      }
    };
    walk(packages, "");
    expect(problems).toEqual([]);
  });
});
