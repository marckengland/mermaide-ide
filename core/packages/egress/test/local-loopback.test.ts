import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { Egress } from "../src/egress.ts";
it("keeps local benchmark authority on the machine despite a configured proxy and audits it", async () => {
  let proxyHits = 0, localHits = 0, forbiddenHits = 0;
  const proxy = createServer((_req, res) => { proxyHits++; res.writeHead(200); res.end("remote proxy"); });
  const forbidden = createServer((_req, res) => { forbiddenHits++; res.end("forbidden"); });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve)); await new Promise<void>(resolve => forbidden.listen(0, "127.0.0.1", resolve));
  const address = (server: ReturnType<typeof createServer>) => { const value = server.address(); if (!value || typeof value === "string") throw new Error("No fixture address"); return `http://127.0.0.1:${value.port}`; };
  const local = createServer((req, res) => { localHits++; if (req.url === "/redirect") { res.writeHead(302, { location: address(forbidden) }); res.end(); } else { expect(req.headers.authorization).toBe("Bearer local-canary"); res.end("local runtime"); } });
  await new Promise<void>(resolve => local.listen(0, "127.0.0.1", resolve));
  const dir = mkdtempSync(join(tmpdir(), "mermaide-loopback-egress-")), auditLog = join(dir, "audit.jsonl"), egress = new Egress({ auditLog, proxy: { httpProxy: address(proxy), httpsProxy: address(proxy), noProxy: "" } });
  try {
    expect(await (await egress.fetch(address(local), { purpose: "test" })).text()).toBe("remote proxy"); expect(proxyHits).toBe(1);
    expect(await (await egress.fetchLoopback(address(local), { purpose: "model:ollama", headers: { authorization: "Bearer local-canary" } })).text()).toBe("local runtime");
    expect(proxyHits).toBe(1); expect(localHits).toBe(1);
    await expect(egress.fetchLoopback(address(local) + "/redirect", { purpose: "model:ollama" })).rejects.toThrow();
    await expect(egress.fetchLoopback("http://example.test", { purpose: "model:ollama" })).rejects.toThrow();
    expect(forbiddenHits).toBe(0); expect(proxyHits).toBe(1);
    const audit = readFileSync(auditLog, "utf8"); expect(audit).toContain('"purpose":"model:ollama"'); expect(audit).not.toContain("local-canary");
  } finally { await egress.close(); for (const server of [local, proxy, forbidden]) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } rmSync(dir, { recursive: true, force: true }); }
});
it("keeps IPv6 loopback direct even when proxy environment variables would forward it", async () => {
  let proxyHits = 0, localHits = 0;
  const proxy = createServer((_req, res) => { proxyHits++; res.end("proxy environment"); }), local = createServer((_req, res) => { localHits++; res.end("IPv6 local"); });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve)); await new Promise<void>(resolve => local.listen(0, "::1", resolve));
  const proxyAddress = proxy.address(), localAddress = local.address(); if (!proxyAddress || typeof proxyAddress === "string" || !localAddress || typeof localAddress === "string") throw new Error("Fixture listener missing");
  const proxyUrl = `http://127.0.0.1:${proxyAddress.port}`, url = `http://[::1]:${localAddress.port}`;
  for (const name of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"]) vi.stubEnv(name, proxyUrl);
  vi.stubEnv("NO_PROXY", ""); vi.stubEnv("no_proxy", "");
  const dir = mkdtempSync(join(tmpdir(), "mermaide-loopback-env-")), egress = new Egress({ auditLog: join(dir, "audit.jsonl") });
  try {
    expect(await (await egress.fetch(url, { purpose: "test" })).text()).toBe("proxy environment"); expect(proxyHits).toBe(1);
    expect(await (await egress.fetchLoopback(url, { purpose: "model:ollama" })).text()).toBe("IPv6 local"); expect(localHits).toBe(1); expect(proxyHits).toBe(1);
    await expect(egress.fetchLoopback(`http://user:synthetic@[::1]:${localAddress.port}`, { purpose: "test" })).rejects.toThrow(); expect(localHits).toBe(1);
  } finally { vi.unstubAllEnvs(); await egress.close(); for (const server of [local, proxy]) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } rmSync(dir, { recursive: true, force: true }); }
});
