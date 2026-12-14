// The sandbox's egress proxy (R10.4; design: "Egress proxy"). A sandboxed process has no
// network of its own: on macOS its Seatbelt profile allows only `localhost:<port>` of this
// proxy, and on Linux it runs in an empty network namespace whose one way out is this proxy's
// unix socket. The proxy speaks HTTP CONNECT (for TLS and anything else tunnelled) and
// absolute-form HTTP (`GET http://host/path`), and lets a request through only when:
//
// - its host is on the process's allowlist (exact names, `*.suffix` for subdomains, and an
//   optional `:port`; without a port an entry covers 80 and 443),
// - the Core's Egress allows the host (local-only mode, R24.3), and
// - the host doesn't resolve to a private, loopback, or link-local address, unless the
//   allowlist names that host exactly (SSRF: a public name pointing at the LAN or the Core).
//
// The proxy connects to the address it checked, never re-resolving the name, so a DNS answer
// that changes between the check and the connect can't redirect it. Every allowed and blocked
// request goes to the egress audit log, without bodies or paths.
//
// Not done: chaining to a corporate upstream proxy (HTTPS_PROXY for the Core's own requests is
// in Egress; the sandbox proxy connects directly).
// SPDX-License-Identifier: Apache-2.0
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, connect, createServer, isIP, type Server, type Socket } from "node:net";
import type { Egress, EgressPurpose, EgressRecord } from "./egress.ts";

/** One allowlist entry: `registry.npmjs.org`, `*.githubusercontent.com`, `localhost:11434`. */
export interface HostRule {
  readonly host: string;
  readonly wildcard: boolean;
  readonly port: number | null;
}

/** Parse allowlist entries. Throws on an entry that isn't a host name or address. */
export function parseHostRules(entries: readonly string[]): HostRule[] {
  return entries.map((entry) => {
    const text = entry.trim().toLowerCase();
    const match = /^(\*\.)?(\[[0-9a-f:.]+\]|[a-z0-9_.-]+)(?::(\d{1,5}))?$/.exec(text);
    const port = match?.[3] === undefined ? null : Number(match[3]);
    if (!match?.[2] || (port !== null && (port < 1 || port > 65535))) throw new Error(`"${entry}" isn't a host allowlist entry (host, *.suffix, optional :port)`);
    const host = match[2].replace(/^\[|\]$/g, "");
    if (match[1] && isIP(host) !== 0) throw new Error(`"${entry}": a wildcard needs a name, not an address`);
    return { host, wildcard: match[1] !== undefined, port };
  });
}

/** How an allowlist matches a host and port: exactly (by name or address), by wildcard, or not. */
export function matchHost(rules: readonly HostRule[], host: string, port: number): "exact" | "wildcard" | null {
  const bare = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  let found: "exact" | "wildcard" | null = null;
  for (const rule of rules) {
    const portOk = rule.port === null ? port === 80 || port === 443 : rule.port === port;
    if (!portOk) continue;
    if (!rule.wildcard && rule.host === bare) return "exact";
    if (rule.wildcard && bare.endsWith(`.${rule.host}`)) found = "wildcard";
  }
  return found;
}

const PRIVATE = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const)
  PRIVATE.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  PRIVATE.addSubnet(net, prefix, "ipv6");

/** Private, loopback, link-local, CGNAT, multicast, or unspecified, including IPv4-mapped and NAT64 forms. */
export function isPrivateAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, "").toLowerCase();
  const family = isIP(bare);
  if (family === 4) return PRIVATE.check(bare, "ipv4");
  if (family !== 6) return true;
  const embedded = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(bare)?.[1];
  if (embedded) return PRIVATE.check(embedded, "ipv4");
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(bare);
  if (hex?.[1] && hex[2]) {
    const high = Number.parseInt(hex[1], 16);
    const low = Number.parseInt(hex[2], 16);
    return PRIVATE.check(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`, "ipv4");
  }
  return PRIVATE.check(bare, "ipv6");
}

export type ProxyLookup = (host: string) => Promise<readonly { readonly address: string; readonly family: number }[]>;

export interface EgressProxyOptions {
  /** `watch` lets turning local-only mode on cut the tunnels already open (Egress.setNetworkMode). */
  readonly egress: Pick<Egress, "allows" | "audit"> & Partial<Pick<Egress, "watch">>;
  /** The process's allowlist (`parseHostRules` syntax). */
  readonly allow: readonly string[];
  readonly purpose: EgressPurpose;
  readonly sessionId?: string;
  /** A unix socket path (Linux), or a loopback TCP port (`0` picks one; macOS). */
  readonly listen: { readonly path: string } | { readonly port: number };
  /** Name resolution; tests map names to local servers. Default: the OS resolver. */
  readonly lookup?: ProxyLookup;
  readonly clock?: () => number;
  /** Host authorization for this connection. Null denies; abort revokes it. */
  readonly permit?: (destination: { readonly host: string; readonly port: number; readonly method: string }) => Promise<AbortSignal | null>;
}

export interface EgressProxy {
  /** The TCP port, when listening on one. */
  readonly port: number | null;
  readonly path: string | null;
  close(): Promise<void>;
}

const HEAD_LIMIT = 64 * 1024;
const HEAD_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 15_000;

/** Start a proxy for one sandboxed process. */
export async function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  const rules = parseHostRules(options.allow);
  const lookup: ProxyLookup = options.lookup ?? ((host) => dnsLookup(host, { all: true, verbatim: true }));
  const clock = options.clock ?? Date.now;
  const sockets = new Set<Socket>();
  const server: Server = createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    handle(client).catch(() => client.destroy());
  });

  const audit = (entry: Pick<EgressRecord, "host" | "method" | "outcome" | "status"> & Partial<EgressRecord>) =>
    options.egress.audit({ purpose: options.purpose, sessionId: options.sessionId ?? null, bytesOut: 0, bytesIn: 0, durationMs: 0, ...entry });

  async function handle(client: Socket): Promise<void> {
    const started = clock();
    const head = await readHead(client);
    if (!head) return void client.destroy();
    const [requestLine = "", ...headerLines] = head.text.split("\r\n");
    const [method = "", target = ""] = requestLine.split(" ");
    const connectForm = method.toUpperCase() === "CONNECT";
    const where = connectForm ? parseAuthority(target, 443) : parseAbsolute(target);
    if (!where) return refuse(client, 400, "Bad Request", "The sandbox proxy takes CONNECT host:port or an absolute http:// URL.");
    const hostLabel = `${where.host.includes(":") ? `[${where.host}]` : where.host}:${where.port}`;
    const block = (reason: string) => {
      audit({ host: hostLabel, method: method.toUpperCase(), outcome: "blocked", status: 403, error: reason });
      refuse(client, 403, "Forbidden", `${hostLabel} ${reason}`);
    };
    const match = matchHost(rules, where.host, where.port);
    if (!match) return block("isn't on this sandbox's network allowlist.");
    if (!options.egress.allows(where.host)) return block("is blocked in local-only mode.");
    let permit: AbortSignal | undefined;
    if (options.permit) {
      try { permit = (await options.permit({ host: where.host, port: where.port, method: method.toUpperCase() })) ?? undefined; } catch { /* A failed admission denies access. */ }
      if (!permit || permit.aborted || client.destroyed) return block("has no active invocation network permit.");
    }
    let permittedUpstream: Socket | undefined;
    const revokePermit = () => { permittedUpstream?.destroy(); client.destroy(); };
    permit?.addEventListener("abort", revokePermit, { once: true });
    client.once("close", () => permit?.removeEventListener("abort", revokePermit));
    let addresses: readonly { readonly address: string; readonly family: number }[];
    try {
      addresses = isIP(where.host) !== 0 ? [{ address: where.host, family: isIP(where.host) }] : await lookup(where.host);
    } catch (error) {
      audit({ host: hostLabel, method: method.toUpperCase(), outcome: "error", status: 502, error: `lookup failed: ${error instanceof Error && "code" in error ? String(error.code) : String(error)}` });
      return refuse(client, 502, "Bad Gateway", `${where.host} didn't resolve.`);
    }
    // Every answer must pass, so a name with one public and one private address can't be used to reach the private one.
    if (addresses.length === 0) return block("didn't resolve to an address.");
    if (match !== "exact" && addresses.some((entry) => isPrivateAddress(entry.address))) return block("resolves to a private or loopback address; list it exactly to allow that.");
    const address = addresses[0]?.address ?? "";
    if (permit?.aborted || client.destroyed || !options.egress.allows(where.host)) return block("lost its network authority before connection.");
    const upstream = connect({ host: address, port: where.port, timeout: CONNECT_TIMEOUT_MS });
    permittedUpstream = upstream;
    sockets.add(upstream);
    let bytesOut = 0;
    let bytesIn = 0;
    let finished = false;
    let connected = false;
    let cut = false;
    const unwatch = options.egress.watch?.(where.host, () => {
      cut = true;
      if (!connected) finish("blocked", null);
      upstream.destroy();
      client.destroy();
    });
    const finish = (outcome: EgressRecord["outcome"], status: number | null, error?: string) => {
      if (finished) return;
      finished = true;
      unwatch?.();
      audit({ host: hostLabel, method: method.toUpperCase(), outcome: cut || permit?.aborted ? "blocked" : outcome, status, bytesOut, bytesIn, durationMs: clock() - started, ...(permit?.aborted ? { error: "invocation network permit ended" } : cut ? { error: "cut when local-only mode turned on" } : error ? { error } : {}) });
    };
    upstream.once("timeout", () => upstream.destroy(new Error("connect timed out")));
    upstream.once("error", (error) => {
      if (!connected) refuse(client, 502, "Bad Gateway", `${hostLabel} can't be reached.`);
      else client.destroy();
      finish("error", null, error.message.slice(0, 200));
    });
    client.once("error", () => upstream.destroy());
    upstream.once("connect", () => {
      connected = true;
      upstream.setTimeout(0);
      if (connectForm) client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      else {
        const path = where.path;
        const headers = headerLines.filter((line) => line !== "" && !/^(proxy-connection|proxy-authorization|connection|keep-alive):/i.test(line));
        const rewritten = `${method} ${path} ${requestLine.split(" ")[2] ?? "HTTP/1.1"}\r\n${[...headers, "Connection: close"].join("\r\n")}\r\n\r\n`;
        upstream.write(rewritten);
        bytesOut += Buffer.byteLength(rewritten);
      }
      if (head.rest.length > 0) {
        upstream.write(head.rest);
        bytesOut += head.rest.length;
      }
      client.on("data", (chunk: Buffer) => (bytesOut += chunk.length));
      upstream.on("data", (chunk: Buffer) => (bytesIn += chunk.length));
      client.pipe(upstream);
      upstream.pipe(client);
      const close = () => finish("ok", connectForm ? 200 : null);
      upstream.once("close", () => {
        client.end();
        close();
      });
      client.once("close", () => {
        upstream.end();
        close();
      });
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    if ("path" in options.listen) server.listen(options.listen.path, () => resolve());
    else server.listen(options.listen.port, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  return {
    port: typeof address === "object" && address ? address.port : null,
    path: "path" in options.listen ? options.listen.path : null,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

function refuse(client: Socket, status: number, text: string, message: string): void {
  const body = `${message}\n`;
  client.end(`HTTP/1.1 ${status} ${text}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}

/** The request head (up to the blank line) and whatever arrived after it. */
function readHead(client: Socket): Promise<{ readonly text: string; readonly rest: Buffer } | undefined> {
  return new Promise((resolve) => {
    let buffered = Buffer.alloc(0);
    const timer = setTimeout(() => done(undefined), HEAD_TIMEOUT_MS);
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf("\r\n\r\n");
      if (end >= 0) return done({ text: buffered.subarray(0, end).toString("latin1"), rest: buffered.subarray(end + 4) });
      if (buffered.length > HEAD_LIMIT) done(undefined);
    };
    const done = (value: { readonly text: string; readonly rest: Buffer } | undefined) => {
      clearTimeout(timer);
      client.off("data", onData);
      client.off("end", onEnd);
      client.pause();
      resolve(value);
    };
    const onEnd = () => done(undefined);
    client.on("data", onData);
    client.once("end", onEnd);
  });
}

function parseAuthority(authority: string, defaultPort: number): { host: string; port: number; path: string } | undefined {
  const match = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9_.-]+)(?::(\d{1,5}))?$/.exec(authority);
  if (!match?.[1]) return undefined;
  const port = match[2] === undefined ? defaultPort : Number(match[2]);
  if (port < 1 || port > 65535) return undefined;
  return { host: match[1].replace(/^\[|\]$/g, "").toLowerCase(), port, path: "" };
}

function parseAbsolute(target: string): { host: string; port: number; path: string } | undefined {
  // Only http: TLS goes through CONNECT, so the proxy never sees or terminates it.
  const match = /^http:\/\/([^/?#]+)([^#]*)$/i.exec(target);
  if (!match?.[1] || match[1].includes("@")) return undefined;
  const where = parseAuthority(match[1], 80);
  return where ? { ...where, path: match[2] || "/" } : undefined;
}
