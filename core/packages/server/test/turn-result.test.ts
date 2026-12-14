import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { createClient, TurnId } from "@mermaide/protocol";
import { Keychain, memoryBackend } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { openTelemetryStore } from "@mermaide/telemetry";
import { harness, ScriptedModel, text, stop } from "../../engine/test/support/scripted.ts";
import { createSurfaceCore } from "../../cli/src/surfaces/runtime.ts";
import { companionCoreFetch } from "../../cli/src/companion-core-fetch.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

it("delivers only a bounded current-turn result after cumulative history exceeds the client cap", async () => {
  const model = new ScriptedModel([[text("Old result"), stop], [text("Short final result"), stop]]), h = harness({ model });
  const { service: catalog, egress, dir } = testCatalog(), telemetry = openTelemetryStore(":memory:"), keychain = new Keychain({ backend: memoryBackend() }), token = "test-token-0123456789-abcdefghijklmnopqrstuv";
  const app = createServer({ engine: h.engine, token, version: "0.0.0", catalog, telemetry, secrets: keychain, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} }), status: { workspace: dir, workspaceHash: "a".repeat(32), pid: 1, startedAt: "2026-11-09T00:00:00Z" } });
  try {
    const baseUrl = `http://127.0.0.1:${await listenLoopback(app, 0)}`, owner = new AbortController(), client = createClient({ baseUrl, token, fetch: companionCoreFetch(baseUrl, owner.signal) });
    const submit = async (prompt: string) => { const r = h.engine.turns.submit(h.sessionId, { prompt }); if (!r.ok) throw new Error(r.error.message); await expect.poll(() => h.engine.turns.get(r.value.id)).toMatchObject({ ok: true, value: { state: "completed" } }); return r.value.id; };
    const old = await submit("Earlier work"); h.store.appendMessage({ sessionId: h.sessionId, turnId: old, at: "2026-11-09T00:00:00Z", message: { role: "user", content: [{ type: "text", text: "old-history-canary ".repeat(5000) }] } });
    const current = await submit("Current work"), endpoint = `${baseUrl}/v1/turns/${current}/result`;
    await expect(createSurfaceCore(client).result(h.sessionId, current)).resolves.toBe("Short final result");
    expect((await fetch(endpoint)).status).toBe(401);
    expect((await fetch(endpoint, { headers: { authorization: "Bearer " + token, origin: "https://untrusted.invalid" } })).status).toBe(403);
    const response = await fetch(endpoint, { headers: { authorization: "Bearer " + token } }), body = await response.text();
    expect(body.length).toBeLessThan(4096); expect(body).not.toContain("old-history-canary"); expect(JSON.parse(body)).toMatchObject({ sessionId: h.sessionId, turnId: current, text: "Short final result", truncated: false });
    expect((await client.call("getTurn", { params: { id: TurnId.parse("trn_00000000000000000000000000") } })).ok).toBe(false);
    expect((await fetch(`${baseUrl}/v1/turns/trn_00000000000000000000000000/result`, { headers: { authorization: "Bearer " + token } })).status).toBe(404);
    h.store.appendMessage({ sessionId: h.sessionId, turnId: current, at: "2026-11-09T00:00:00Z", message: { role: "assistant", content: [{ type: "reasoning", text: "hidden-reasoning-canary" }, { type: "text", text: "x".repeat(2000) }] } });
    const large = await (await fetch(endpoint, { headers: { authorization: "Bearer " + token } })).text();
    expect(JSON.parse(large)).toMatchObject({ text: "x".repeat(1300), truncated: true }); expect(large).not.toContain("hidden-reasoning-canary"); expect(model.requests).toHaveLength(2);
    expect(h.store.turnMessages(current).at(-1)?.content).toContainEqual({ type: "text", text: "x".repeat(2000) });
  } finally { await app.close(); await h.engine.close(); h.db.close(); telemetry.close(); await egress.close(); rmSync(dir, { recursive: true, force: true }); }
});
