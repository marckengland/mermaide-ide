import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Keychain, memoryBackend } from "@mermaide/keychain";
import { Session, SessionId, TurnId } from "@mermaide/protocol";
import { createCompanionReader, createSessionStore, migrate, openDatabase } from "@mermaide/storage";
import { createRelay } from "../../../../relay/src/server.ts";
import { CompanionService } from "../../cli/src/companion.ts";
import { CompanionStore } from "../../cli/src/companion-store.ts";
import { PhoneClient } from "../src/phone-client.ts";

it("recovers native confirmation even when its old poll starts after the relay route was reset", async () => {
  const f = await fixture(); await f.client.close();
  let hold = false, release: () => void = () => {}; const gate = new Promise<void>(resolve => { release = resolve; });
  const client = new PhoneClient({ ...f.options, changed: state => { f.options.changed(state); if (state.state === "pending") hold = true; }, fetch: async (input, init) => { if (init?.method === "GET" && hold) { hold = false; await gate; } return fetch(input, init); } });
  cleanups.push(() => client.close()); await client.pair(JSON.stringify(f.offer)); await expect.poll(() => client.state.state).toBe("pending");
  await f.confirm(); release(); await expect.poll(() => client.state.state).toBe("paired");
  expect(f.operationKeys).toHaveLength(0);
}, 20_000);

it("cancels an uncertain old action before pairing with another workspace", async () => {
  const f = await fixture(); await f.client.close(); const other = await fixture(); await other.client.close();
  let dropped = false;
  const client = new PhoneClient({ ...f.options, fetch: async (input, init) => { const response = await fetch(input, init); if (init?.method === "GET" && String(input).includes(f.offer.routeId) && f.operationKeys.length > 0) { dropped = true; await response.body?.cancel(); throw new Error("Lost old workspace response"); } return response; } });
  cleanups.push(() => client.close()); await client.pair(JSON.stringify(f.offer)); await expect.poll(() => client.state.state).toBe("pending"); await f.confirm(); await expect.poll(() => client.state.state).toBe("paired");
  const outcome = client.request({ type: "submit_reply", sessionId, text: "Never forward to another workspace" }).then(reply => ({ reply, error: null }), error => ({ reply: null, error: error as Error }));
  await expect.poll(() => dropped).toBe(true); await client.pair(JSON.stringify(other.offer)); await expect.poll(() => client.state.state).toBe("pending"); await other.confirm(); await expect.poll(() => client.state.state).toBe("paired");
  expect((await outcome).error).toBeInstanceOf(Error); expect(other.operationKeys).toHaveLength(0);
}, 20_000);

const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const sessionId = SessionId.parse("ses_00000000000000000000000001"), turnId = TurnId.parse("trn_00000000000000000000000001");
async function fixture() {
  const relay = createRelay(); await relay.listen({ host: "127.0.0.1", port: 0 }); cleanups.push(() => relay.close());
  const root = mkdtempSync(join(tmpdir(), "mermaide-phone-client-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const db = openDatabase(":memory:"); migrate(db); cleanups.push(() => db.close());
  const at = "2026-11-04T00:00:00.000Z";
  createSessionStore(db).insert(Session.parse({ id: sessionId, title: "Phone fixture", titleSource: "user", type: "vibe", mode: "autopilot", status: "idle", pinned: false, model: null, effort: null, agent: "build", createdAt: at, updatedAt: at }));
  let saved: unknown = null; const states: unknown[] = [], operationKeys: string[] = [];
  const store = { load: async () => structuredClone(saved), save: async (value: unknown) => { saved = structuredClone(value); }, clear: async () => { saved = null; } };
  const desktopStore = new CompanionStore({ dataDir: root, workspaceHash: "a".repeat(32), keychain: new Keychain({ backend: memoryBackend() }), allowLoopback: true });
  const service = new CompanionService({ store: desktopStore, workspaceHash: "a".repeat(32), reader: createCompanionReader(db), runtime: () => ({ submit: async (_sessionId, _text, key) => { operationKeys.push(key); return turnId; }, end: async () => {}, attention: async () => [], review: async () => undefined, answer: async () => {} }), fetch, allowLoopback: true, changed: () => {}, desktopHandoff: () => {} });
  await service.start(); cleanups.push(() => service.close());
  const offer = await service.pair(relay.listeningOrigin);
  const options = { store, fetch, random: randomBytes, allowLoopback: true, name: "Native phone fixture", changed: (state: unknown) => { states.push(state); } };
  const client = new PhoneClient(options); cleanups.push(() => client.close());
  const confirm = async () => { const status = service.status(); await service.confirm({ routeId: offer.routeId, fingerprint: status.device!.fingerprint, approved: true }); };
  return { offer, service, client, options, store, desktopStore, states, operationKeys, confirm, saved: () => saved };
}

it("persists device keys, waits for desktop approval, reconnects, and exposes no credentials in UI state", async () => {
  const f = await fixture(); await f.client.pair(JSON.stringify(f.offer));
  await expect.poll(() => f.client.state.state).toBe("pending");
  await expect(f.client.request({ type: "list_sessions" })).rejects.toThrow(/paired/i);
  expect(f.operationKeys).toHaveLength(0); await f.confirm();
  await expect.poll(() => f.client.state.state).toBe("paired");
  expect(await f.client.request({ type: "list_sessions" })).toMatchObject({ type: "sessions", data: { sessions: [{ id: sessionId }] } });
  expect(await f.client.request({ type: "submit_reply", sessionId, text: "One reply" })).toMatchObject({ type: "accepted", turnId });
  await f.client.pause(); const restarted = new PhoneClient(f.options); cleanups.push(() => restarted.close()); await restarted.start();
  await expect.poll(() => restarted.state.state).toBe("paired");
  const saved = f.saved() as { keys: { secret: string }; bootstrap: boolean; candidate?: string };
  expect(saved.bootstrap).toBe(false); expect(saved.candidate).toBeUndefined(); expect(saved.keys.secret).not.toBe(f.offer.secret);
  for (const secret of [f.offer.secret, f.offer.relayToken, saved.keys.secret]) expect(JSON.stringify(f.states)).not.toContain(secret);
  await restarted.forget(); expect(f.saved()).toBeNull(); expect(restarted.state.state).toBe("unpaired");
}, 20_000);

it("recovers a lost handshake finish after app restart from a candidate saved before phone hello", async () => {
  const f = await fixture(); await f.client.close(); let dropped = false, candidateAtHello = false;
  const phoneFetch: typeof fetch = async (input, init) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as { packet?: { kind: string } } : undefined;
    if (body?.packet?.kind === "phone") candidateAtHello = typeof (f.saved() as { candidate?: unknown })?.candidate === "string";
    const response = await fetch(input, init);
    if (init?.method === "GET" && !dropped) {
      const value = await response.clone().json() as { packets: { kind: string }[] };
      if (value.packets.some(packet => packet.kind === "finish")) { dropped = true; await response.body?.cancel(); throw new Error("Isolated lost delivery"); }
    }
    return response;
  };
  const first = new PhoneClient({ ...f.options, fetch: phoneFetch }); cleanups.push(() => first.close()); await first.pair(JSON.stringify(f.offer));
  await expect.poll(() => dropped).toBe(true); await first.close(); expect(candidateAtHello).toBe(true);
  const restarted = new PhoneClient(f.options); cleanups.push(() => restarted.close()); await restarted.start();
  await expect.poll(() => restarted.state.state).toBe("pending");
  expect((f.saved() as { keys: { secret: string } }).keys.secret).toBe((await f.desktopStore.load())!.keys.secret);
  expect(f.operationKeys).toHaveLength(0);
}, 20_000);

it("retries a lost action acknowledgement with the same request ID over a fresh authenticated connection", async () => {
  const f = await fixture(); await f.client.close(); let dropped = false;
  const client = new PhoneClient({ ...f.options, fetch: async (input, init) => {
    const response = await fetch(input, init);
    if (init?.method === "GET" && f.operationKeys.length > 0 && !dropped) { dropped = true; await response.body?.cancel(); throw new Error("Isolated lost acknowledgement"); }
    return response;
  } }); cleanups.push(() => client.close());
  await client.pair(JSON.stringify(f.offer)); await expect.poll(() => client.state.state).toBe("pending"); await f.confirm();
  await expect.poll(() => client.state.state).toBe("paired");
  expect(await client.request({ type: "submit_reply", sessionId, text: "Keep its operation key" })).toMatchObject({ type: "accepted", turnId });
  expect(dropped).toBe(true); expect(f.operationKeys.length).toBeGreaterThanOrEqual(2); expect(new Set(f.operationKeys).size).toBe(1);
}, 20_000);

it("rejects expired or malformed pairing input before storing or contacting it", async () => {
  const f = await fixture(); await f.client.close(); let calls = 0, writes = 0;
  const client = new PhoneClient({ ...f.options, fetch: async () => { calls++; throw new Error("Must not contact"); }, store: { ...f.store, save: async () => { writes++; } } }); cleanups.push(() => client.close());
  await expect(client.pair(JSON.stringify({ ...f.offer, expiresAt: 1 }))).rejects.toThrow(/expired|pairing/i);
  await expect(client.pair(JSON.stringify({ ...f.offer, relayUrl: "https://user:password@relay.example" }))).rejects.toThrow(/pairing/i);
  expect(calls).toBe(0); expect(writes).toBe(0);
});
