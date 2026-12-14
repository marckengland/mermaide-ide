import { afterEach, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keychain } from "@mermaide/keychain";
import { SurfaceStore } from "../../src/surfaces/store.ts";
import { MessagingService } from "../../src/surfaces/service.ts";
import type { SurfaceCore } from "../../src/surfaces/runtime.ts";
const cleanup: (() => Promise<void> | void)[] = []; afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
it("does no network or credential access until explicitly configured and cuts polling on revocation", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "surfaces-service-"))); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new SurfaceStore(root, "a".repeat(32)), keychain = new Keychain(); await keychain.set("messaging:bot", "canary-token");
  let secrets = 0, requests = 0, aborted = false; const owner = new AbortController();
  const service = new MessagingService({ store, signal: owner.signal, secrets: { async get(name) { secrets++; return keychain.get(name); } }, core: () => ({} as SurfaceCore), redact: value => value, remember: () => {}, warn: () => {}, network: {
    async fetch(url, init) { requests++; if (String(url).endsWith("getMe")) return new Response(JSON.stringify({ ok: true, result: { id: 999, is_bot: true } })); await new Promise<void>(resolve => { init.signal?.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true }); }); throw new Error("Cancelled"); },
    webSocket() { throw new Error("No socket expected"); },
  } }); cleanup.push(() => service.close());
  await service.refresh(); expect(requests).toBe(0); expect(secrets).toBe(0);
  store.configure({ kind: "telegram", users: ["123"], tokenRef: "messaging:bot", disclose: true });
  await service.refresh(); const deadline = Date.now() + 2000; while (requests < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5)); expect(requests).toBe(2); expect(secrets).toBe(1);
  store.disable("telegram"); await service.refresh(); expect(aborted).toBe(true); expect(requests).toBe(2);
});
