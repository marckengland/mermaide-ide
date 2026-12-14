import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockAgent } from "undici";
import { afterEach, expect, it } from "vitest";
import { Egress, EgressBlockedError, readOpenVsxMetadata } from "../src/index.ts";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function fixture(localOnly = false) {
  const root = mkdtempSync(join(tmpdir(), "mermaide-open-vsx-")); const auditLog = join(root, "audit.jsonl");
  const dispatcher = new MockAgent(); dispatcher.disableNetConnect();
  const network = new Egress({ auditLog, dispatcher, localOnly, allowHosts: ["open-vsx.org"] });
  cleanup.push(async () => { await network.close(); rmSync(root, { recursive: true, force: true }); });
  return { network, remote: dispatcher.get("https://open-vsx.org"), records: () => readFileSync(auditLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>) };
}
it("reads only fixed Open VSX metadata through audited Core egress", async () => {
  const f = fixture(); f.remote.intercept({ path: "/api/safe/editor", method: "GET" }).reply(200, '{"namespace":"safe","name":"editor"}');
  expect(await readOpenVsxMetadata(f.network, "safe", "editor")).toEqual({ namespace: "safe", name: "editor" });
  expect(f.records()).toMatchObject([{ host: "open-vsx.org", purpose: "registry", method: "GET", outcome: "ok", bytesOut: 0, bytesIn: 36 }]);
});
it("blocks and audits registry traffic in Core local-only mode even with an allowed host", async () => {
  const f = fixture(true);
  await expect(readOpenVsxMetadata(f.network, "safe")).rejects.toBeInstanceOf(EgressBlockedError);
  expect(f.records()).toMatchObject([{ host: "open-vsx.org", purpose: "registry", outcome: "blocked", bytesOut: 0, bytesIn: 0 }]);
});
it.each(["../other", "https://evil.invalid", "safe/name", "safe?extension=other"])("refuses a non-name namespace %s before any request", async (namespace) => {
  const f = fixture(); await expect(readOpenVsxMetadata(f.network, namespace)).rejects.toThrow("name");
});
it("refuses redirects, oversized streamed JSON, and non-object responses", async () => {
  const f = fixture();
  f.remote.intercept({ path: "/api/safe", method: "GET" }).reply(302, "", { headers: { location: "https://elsewhere.invalid" } });
  await expect(readOpenVsxMetadata(f.network, "safe")).rejects.toThrow();
  f.remote.intercept({ path: "/api/safe", method: "GET" }).reply(200, JSON.stringify({ data: "x".repeat(1_048_577) }));
  await expect(readOpenVsxMetadata(f.network, "safe")).rejects.toThrow("bound");
  f.remote.intercept({ path: "/api/safe", method: "GET" }).reply(200, "[]");
  await expect(readOpenVsxMetadata(f.network, "safe")).rejects.toThrow("object");
});
