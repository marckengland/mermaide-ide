// Preload for the idle-network test: blocks and reports every outbound network attempt
// (TCP/TLS connects, DNS lookups, UDP sends). Inbound connections to the Core's own
// listener are unaffected. Use with: node --import ./block-network.mjs …
import dgram from "node:dgram";
import dns from "node:dns";
import net from "node:net";

const report = (what) => process.stderr.write(`MERMAIDE_OUTBOUND ${what}\n`);
const blocked = (code) => Object.assign(new Error("outbound network blocked by the idle-network test"), { code });

net.Socket.prototype.connect = function connect(...args) {
  const [first, second] = args;
  const target = typeof first === "object" && first !== null ? `${first.host ?? first.path ?? ""}:${first.port ?? ""}` : `${String(second ?? "")}:${String(first)}`;
  report(`connect ${target}`);
  process.nextTick(() => this.destroy(blocked("ENETUNREACH")));
  return this;
};

// Looking up an IP literal or "localhost" never leaves the machine (Fastify does this when it
// binds 127.0.0.1), so those go through. Any other name is an outbound lookup.
const isLocal = (hostname) => net.isIP(String(hostname)) !== 0 || hostname === "localhost";
const lookup = dns.lookup;
const lookupAsync = dns.promises.lookup;
dns.lookup = (hostname, ...rest) => {
  if (isLocal(hostname)) return lookup(hostname, ...rest);
  report(`dns.lookup ${hostname}`);
  const callback = rest.at(-1);
  if (typeof callback === "function") process.nextTick(callback, blocked("ENOTFOUND"));
};
dns.promises.lookup = async (hostname, ...rest) => {
  if (isLocal(hostname)) return lookupAsync(hostname, ...rest);
  report(`dns.promises.lookup ${hostname}`);
  throw blocked("ENOTFOUND");
};

dgram.Socket.prototype.send = function send() {
  report("dgram.send");
};
