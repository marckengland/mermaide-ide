// A recording HTTP proxy for build verification: it logs the host of every request that passes
// through it (CONNECT tunnels and plain HTTP), forwards allowed traffic, and refuses hosts on
// the deny list. Used by verify-build.mjs to prove the IDE sends nothing to Microsoft.
// SPDX-License-Identifier: Apache-2.0
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";

/**
 * Hosts Mermaide must never contact: Microsoft telemetry, experiments, the VS Code marketplace
 * and CDNs, Copilot, and Microsoft account endpoints.
 */
export const FORBIDDEN_HOSTS = [
  /(^|\.)microsoft\.com$/i,
  /(^|\.)visualstudio\.com$/i,
  /(^|\.)vsassets\.io$/i,
  /(^|\.)vscode-cdn\.net$/i,
  /(^|\.)vscode-unpkg\.net$/i,
  /(^|\.)vscode\.dev$/i,
  /(^|\.)azure\.com$/i,
  /(^|\.)azureedge\.net$/i,
  /(^|\.)windows\.net$/i,
  /(^|\.)msedge\.net$/i,
  /(^|\.)live\.com$/i,
  /(^|\.)microsoftonline\.com$/i,
  /(^|\.)aka\.ms$/i,
  /(^|\.)exp-tas\.com$/i,
  /(^|\.)githubcopilot\.com$/i,
  /(^|\.)copilot-proxy\.githubusercontent\.com$/i,
  /(^|\.)bing\.com$/i,
];

export const isForbidden = (host) => FORBIDDEN_HOSTS.some((pattern) => pattern.test(host));

/** Start the recorder on 127.0.0.1 and a random port. */
export async function startRecorder() {
  /** @type {{ host: string, kind: "connect" | "http", blocked: boolean, error?: string }[]} */
  const seen = [];
  const server = createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end();
      return;
    }
    const blocked = isForbidden(url.hostname);
    seen.push({ host: url.hostname, kind: "http", blocked });
    if (blocked) {
      res.writeHead(403).end();
      return;
    }
    const upstream = httpRequest({ host: url.hostname, port: url.port || 80, path: `${url.pathname}${url.search}`, method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on("error", () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  // Tunnels leave the HTTP server's connection tracking, so close() has to end them itself.
  const tunnels = new Set();
  server.on("connect", (req, socket, head) => {
    tunnels.add(socket);
    socket.on("close", () => tunnels.delete(socket));
    const [host = "", port = "443"] = (req.url ?? "").split(":");
    const blocked = isForbidden(host);
    /** @type {{ host: string, kind: "connect", blocked: boolean, error?: string }} */
    const entry = { host, kind: "connect", blocked };
    seen.push(entry);
    if (blocked) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    let established = false;
    const upstream = connect(Number(port), host, () => {
      established = true;
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", (error) => {
      entry.error = typeof error.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : "UNKNOWN";
      // After CONNECT succeeds, every byte belongs to the tunnel (usually TLS), not HTTP.
      if (established) socket.destroy();
      else socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    socket.on("error", () => upstream.destroy());
    socket.on("close", () => upstream.destroy());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise((resolve) => {
        for (const socket of tunnels) socket.destroy();
        server.closeAllConnections();
        server.close(() => resolve(undefined));
      }),
  };
}
