// Task 3.8: the sandbox's egress proxy — the allowlist, the private-address check, local-only
// mode, CONNECT and absolute-form HTTP, and the audit log.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Egress, isPrivateAddress, matchHost, parseHostRules, startEgressProxy, type EgressProxy, type EgressRecord } from "../src/index.ts";

describe("host allowlist", () => {
  it("parses exact names, wildcards, addresses, and ports", () => {
    expect(parseHostRules(["Registry.npmjs.org", "*.githubusercontent.com", "localhost:11434", "[::1]:8080"])).toEqual([
      { host: "registry.npmjs.org", wildcard: false, port: null },
      { host: "githubusercontent.com", wildcard: true, port: null },
      { host: "localhost", wildcard: false, port: 11434 },
      { host: "::1", wildcard: false, port: 8080 },
    ]);
    for (const bad of ["", "http://x.com", "x.com:0", "x.com:70000", "*.1.2.3.4", "a b"]) expect(() => parseHostRules([bad]), bad).toThrow();
  });
  it("matches a wildcard on subdomains only, and a rule without a port on 80 and 443 only", () => {
    const rules = parseHostRules(["*.example.com", "api.test", "db.test:5432"]);
    expect(matchHost(rules, "a.b.example.com", 443)).toBe("wildcard");
    expect(matchHost(rules, "example.com", 443)).toBeNull();
    expect(matchHost(rules, "evilexample.com", 443)).toBeNull();
    expect(matchHost(rules, "API.test.", 80)).toBe("exact");
    expect(matchHost(rules, "api.test", 22)).toBeNull();
    expect(matchHost(rules, "db.test", 5432)).toBe("exact");
    expect(matchHost(rules, "db.test", 443)).toBeNull();
  });
  it("never lets a wildcard match a host outside its suffix (property)", () => {
    const label = fc.stringMatching(/^[a-z0-9]{1,10}$/);
    fc.assert(
      fc.property(label, label, fc.array(label, { maxLength: 3 }), (suffix, other, prefix) => {
        fc.pre(suffix !== other);
        const rules = parseHostRules([`*.${suffix}.com`]);
        return matchHost(rules, [...prefix, `${other}.com`].join("."), 443) === null && matchHost(rules, [...prefix, `x${suffix}.com`].join("."), 443) === null;
      }),
    );
  });
  it("recognizes private, loopback, and link-local addresses in their spellings", () => {
    for (const address of ["10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "127.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::10.0.0.1", "not-an-ip"]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
    for (const address of ["8.8.8.8", "172.32.0.1", "2606:4700::1111", "::ffff:8.8.8.8"]) expect(isPrivateAddress(address), address).toBe(false);
  });
});

describe("startEgressProxy", () => {
  let upstream: Server;
  let upstreamPort = 0;
  const dir = mkdtempSync(join(tmpdir(), "mermaide-proxy-"));
  const auditLog = join(dir, "egress.jsonl");
  const egress = new Egress({ auditLog });
  const local = new Egress({ auditLog, localOnly: true, allowHosts: ["lan.test"] });
  const names: Record<string, string> = { "public.test": "93.184.216.34", "lan.test": "127.0.0.1", "pinned.test": "127.0.0.1", "mixed.test": "8.8.8.8" };
  const lookup = (host: string) =>
    Promise.resolve(host.endsWith("mixed.test") ? [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }] : names[host] ? [{ address: names[host] ?? "", family: 4 }] : []);
  const proxies: EgressProxy[] = [];
  const start = async (allow: string[], through: Egress = egress) => {
    const proxy = await startEgressProxy({ egress: through, allow, purpose: "sandbox:test", listen: { port: 0 }, lookup });
    proxies.push(proxy);
    return proxy;
  };
  /** Send a request; with `after`, send it through an established tunnel. Resolves once the answer is complete. */
  const send = (proxy: EgressProxy, request: string, after?: string) =>
    new Promise<string>((resolve) => {
      const socket = connect(proxy.port ?? 0, "127.0.0.1", () => socket.write(request));
      let data = "";
      let sent = false;
      const done = () => {
        socket.destroy();
        resolve(data);
      };
      socket.on("data", (chunk) => {
        data += chunk.toString();
        const established = data.startsWith("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (established && after !== undefined && !sent) {
          sent = true;
          socket.write(after);
        }
        if (data.includes("echo:") && (after === undefined || data.includes(`echo:${after}`))) done();
        else if (!established && data.startsWith("HTTP/1.1 ") && data.includes("\n\n")) done();
      });
      socket.on("close", () => resolve(data));
      socket.on("error", () => resolve(data));
    });
  const records = (): EgressRecord[] => readFileSync(auditLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as EgressRecord);

  beforeAll(async () => {
    upstream = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.on("data", (chunk) => socket.write(`echo:${chunk.toString()}`));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    upstreamPort = typeof address === "object" && address ? address.port : 0;
  });
  afterAll(async () => {
    for (const proxy of proxies) await proxy.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await egress.close();
    await local.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("tunnels CONNECT to an exactly listed host at the address it checked, and audits it", async () => {
    const proxy = await start([`pinned.test:${upstreamPort}`]);
    const reply = await send(proxy, `CONNECT pinned.test:${upstreamPort} HTTP/1.1\r\nHost: x\r\n\r\n`, "ping");
    expect(reply).toContain("HTTP/1.1 200 Connection Established");
    expect(reply).toContain("echo:ping");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(records()).toContainEqual(expect.objectContaining({ host: `pinned.test:${upstreamPort}`, method: "CONNECT", outcome: "ok", purpose: "sandbox:test", bytesOut: 4 }));
  });
  it("forwards absolute-form HTTP in origin form, without proxy headers", async () => {
    const proxy = await start([`pinned.test:${upstreamPort}`]);
    const reply = await send(proxy, `GET http://pinned.test:${upstreamPort}/path?q=1 HTTP/1.1\r\nHost: pinned.test\r\nProxy-Authorization: secret\r\n\r\n`);
    expect(reply).toContain("echo:GET /path?q=1 HTTP/1.1\r\nHost: pinned.test\r\nConnection: close\r\n\r\n");
    expect(reply).not.toContain("secret");
  });
  it("answers 403 for hosts off the allowlist, and audits the block", async () => {
    const proxy = await start(["public.test"]);
    expect(await send(proxy, "CONNECT other.test:443 HTTP/1.1\r\n\r\n")).toMatch(/^HTTP\/1\.1 403 Forbidden/);
    expect(await send(proxy, `CONNECT public.test:${upstreamPort} HTTP/1.1\r\n\r\n`)).toMatch(/^HTTP\/1\.1 403/); // the port isn't 80 or 443
    expect(records()).toContainEqual(expect.objectContaining({ host: "other.test:443", outcome: "blocked", status: 403 }));
  });
  it("blocks a wildcard or name match that resolves to a private address, unless listed exactly", async () => {
    const proxy = await start(["*.test:1", `lan.test:${upstreamPort}`, "*.mixed.test"]);
    expect(await send(proxy, "CONNECT sub.lan.test:1 HTTP/1.1\r\n\r\n")).toMatch(/^HTTP\/1\.1 403/);
    expect(await send(proxy, "CONNECT a.mixed.test:443 HTTP/1.1\r\n\r\n")).toMatch(/private or loopback/);
    expect(await send(proxy, `CONNECT lan.test:${upstreamPort} HTTP/1.1\r\n\r\n`, "x")).toContain("200 Connection Established");
    expect(await send(proxy, "CONNECT 127.0.0.1:1 HTTP/1.1\r\n\r\n")).toMatch(/^HTTP\/1\.1 403/);
  });
  it("applies local-only mode on top of the allowlist", async () => {
    const proxy = await start(["public.test", `lan.test:${upstreamPort}`], local);
    expect(await send(proxy, "CONNECT public.test:443 HTTP/1.1\r\n\r\n")).toMatch(/local-only/);
    expect(await send(proxy, `CONNECT lan.test:${upstreamPort} HTTP/1.1\r\n\r\n`, "y")).toContain("echo:y");
  });
  it("closes an open tunnel when local-only mode turns on and blocks its host (task 4.9)", async () => {
    const live = new Egress({ auditLog });
    const proxy = await start([`pinned.test:${upstreamPort}`], live);
    const socket = connect(proxy.port ?? 0, "127.0.0.1");
    let data = "";
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.on("error", () => undefined);
    await new Promise<void>((resolve) => {
      socket.on("data", (chunk) => {
        data += chunk.toString();
        if (data.includes("echo:ping")) resolve();
      });
      socket.write(`CONNECT pinned.test:${upstreamPort} HTTP/1.1\r\n\r\n`);
      setTimeout(() => socket.write("ping"), 50);
    });
    expect(live.setNetworkMode({ localOnly: true, allowHosts: [] })).toEqual({ cut: 1 });
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await live.close();
    expect(records().at(-1)).toMatchObject({ host: `pinned.test:${upstreamPort}`, method: "CONNECT", outcome: "blocked", error: expect.stringContaining("local-only") });
    // Its host is blocked for new tunnels too.
    expect(await send(proxy, `CONNECT pinned.test:${upstreamPort} HTTP/1.1\r\n\r\n`)).toMatch(/local-only/);
  });
  it("rejects requests it doesn't understand", async () => {
    const proxy = await start(["public.test"]);
    expect(await send(proxy, "GET /relative HTTP/1.1\r\n\r\n")).toMatch(/^HTTP\/1\.1 400/);
    expect(await send(proxy, "GET https://public.test/ HTTP/1.1\r\n\r\n")).toMatch(/^HTTP\/1\.1 400/);
    expect(await send(proxy, "GET http://user@public.test/ HTTP/1.1\r\n\r\n")).toMatch(/^HTTP\/1\.1 400/);
  });
});
