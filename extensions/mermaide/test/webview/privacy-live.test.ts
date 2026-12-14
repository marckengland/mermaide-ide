// Task 4.9: the Privacy page's data path end to end, against a real Core process: the webview
// host channel → the extension's relay with the Privacy grant → the Core's egress log and
// network routes, and the local-only toggle through NetworkModeSync (settings first, then the
// Core), which blocks the next non-loopback request at once.
import { EgressLogPage, NetworkMode, NetworkModeResult, SessionId, type HostToWebview, type RouteId, type WebviewToHost } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebviewRelay, type WebviewGrant } from "../../src/bridge/relay.ts";
import { NetworkModeSync, normalizeLocalOnly, type LocalOnlySettings } from "../../src/privacy/network-sync.ts";
import { PRIVACY_GRANT } from "../../src/privacy/routes.ts";
import { connectHost, type HostChannel } from "../../webview/shared/host.ts";
import { startCore, until, type Cleanup } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A model provider on a non-loopback address: local-only mode must block it before any connection. */
const REMOTE = "10.255.255.1:9";
const remoteModels = () => `version: 1
providers:
  remote: { name: Remote, sdk: openai-compatible, api: "http://${REMOTE}/v1", env: [FAKE_API_KEY] }
models:
  remote/model-1: { price: { input: 2, output: 8 } }
roles:
  default: [remote/model-1]
`;

/** The IDE's settings, in memory: what `mermaide.network.localOnly` and `localOnlyAllowHosts` hold. */
function memorySettings(initial: { localOnly: unknown; allowHosts: unknown }) {
  const state = { ...initial };
  const writes: LocalOnlySettings[] = [];
  return {
    state,
    writes,
    port: {
      read: () => ({ ...state }),
      write: async (settings: LocalOnlySettings) => {
        writes.push(settings);
        state.localOnly = settings.localOnly;
        state.allowHosts = [...settings.allowHosts];
      },
    },
  };
}

/** A webview on the relay, messages structured-cloned as postMessage does. */
function panel(relay: WebviewRelay, grant: WebviewGrant): HostChannel {
  const target = new EventTarget();
  const port = {
    postMessage: (message: HostToWebview) => {
      const data = structuredClone(message);
      queueMicrotask(() => target.dispatchEvent(new MessageEvent("message", { data })));
      return true;
    },
  };
  cleanups.push(relay.attach(port, grant));
  return connectHost({ postMessage: (message: WebviewToHost) => relay.receive(port, structuredClone(message)) }, target);
}

async function setup() {
  const core = await startCore(cleanups, { replies: [{ pieces: ["unused"] }], models: remoteModels });
  const settings = memorySettings({ localOnly: false, allowHosts: [] });
  const logs: string[] = [];
  const sync = new NetworkModeSync({ settings: settings.port, call: (route: RouteId, request) => core.bridge.call(route, request), log: (line) => logs.push(line) });
  const relay = new WebviewRelay({ call: (route, request) => core.bridge.call(route, request), network: (mode) => sync.set(mode) });
  return { core, settings, sync, relay, logs, privacy: panel(relay, PRIVACY_GRANT) };
}

describe("Privacy page against a live Core", () => {
  it("turns local-only on from the page: the settings are written, and the next remote request is blocked at once", async () => {
    const { core, settings, privacy } = await setup();
    expect(await privacy.call("getNetworkMode", {}, NetworkMode)).toEqual({ ok: true, value: { localOnly: false, allowHosts: [] } });

    const on = await privacy.setNetwork({ localOnly: true, allowHosts: ["gpu.lan"] });
    // Nothing was open when it was turned on (the Core has its own home, so no stray MCP servers).
    expect(NetworkModeResult.safeParse(on.ok ? on.value : undefined).data).toEqual({ mode: { localOnly: true, allowHosts: ["gpu.lan"] }, cut: 0 });
    expect(settings.writes).toEqual([{ localOnly: true, allowHosts: ["gpu.lan"] }]);
    expect(await privacy.call("getNetworkMode", {}, NetworkMode)).toEqual({ ok: true, value: { localOnly: true, allowHosts: ["gpu.lan"] } });

    // A turn on the remote model: its provider request is refused before it connects, and the
    // audit log says so.
    const created = await core.bridge.call("createSession", { body: {} });
    const session = SessionId.parse(created.ok && typeof created.value === "object" && created.value !== null && "id" in created.value ? created.value.id : undefined);
    expect((await core.bridge.call("createTurn", { params: { id: session }, body: { prompt: "Say hi" } })).ok).toBe(true);
    let blocked: EgressLogPage["records"] = [];
    const poll = async () => {
      while (blocked.length === 0) {
        const page = await privacy.call("getEgressLog", { query: { outcome: "blocked", purpose: "model" } }, EgressLogPage);
        if (page.ok) blocked = page.value.records;
        if (blocked.length === 0) await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    await Promise.race([poll(), new Promise((_, reject) => setTimeout(() => reject(new Error("no blocked request logged")), 20_000))]);
    expect(blocked[0]).toMatchObject({ host: REMOTE, purpose: "model:remote", sessionId: session, outcome: "blocked", bytesIn: 0 });
    const summary = await privacy.call("getEgressLog", { query: {} }, EgressLogPage);
    expect(summary.ok && summary.value.summary).toEqual(expect.arrayContaining([expect.objectContaining({ host: REMOTE, purpose: "model:remote", blocked: expect.any(Number) })]));

    // Turning it off from the page writes the settings back and the Core follows.
    const off = await privacy.setNetwork({ localOnly: false, allowHosts: [] });
    expect(off.ok).toBe(true);
    expect(settings.state).toEqual({ localOnly: false, allowHosts: [] });
    expect(await privacy.call("getNetworkMode", {}, NetworkMode)).toEqual({ ok: true, value: { localOnly: false, allowHosts: [] } });
  }, 60_000);

  it("follows the settings when they change elsewhere and after a Core restart, and only the Privacy grant may toggle", async () => {
    const { core, settings, sync, relay, logs, privacy } = await setup();
    // Settings edited in the Settings UI (the extension calls apply on the change event); a bad entry is left out.
    settings.state.localOnly = true;
    settings.state.allowHosts = ["10.0.0.5", "http://nope", "GPU.lan"];
    expect(await sync.apply()).toMatchObject({ ok: true, value: { mode: { localOnly: true, allowHosts: ["10.0.0.5", "gpu.lan"] } } });
    expect(logs.join("\n")).toContain("http://nope");
    expect(await privacy.call("getNetworkMode", {}, NetworkMode)).toMatchObject({ ok: true, value: { localOnly: true } });

    // A restart starts the Core from its launch environment (off here); the extension applies the settings again once it's healthy.
    await core.bridge.restart();
    await until(() => core.bridge.state.kind === "healthy", "healthy after restart");
    expect(await privacy.call("getNetworkMode", {}, NetworkMode)).toMatchObject({ ok: true, value: { localOnly: false } });
    await sync.apply();
    expect(await privacy.call("getNetworkMode", {}, NetworkMode)).toEqual({ ok: true, value: { localOnly: true, allowHosts: ["10.0.0.5", "gpu.lan"] } });

    // Other panels can't toggle it or call the Core's route directly, and the Privacy page can't call putNetworkMode.
    const usage = panel(relay, { routes: new Set<RouteId>(["getUsage"]) });
    expect(await usage.setNetwork({ localOnly: false, allowHosts: [] })).toMatchObject({ ok: false, error: { status: 403 } });
    expect(await privacy.call("putNetworkMode", { body: { localOnly: false, allowHosts: [] } }, NetworkModeResult)).toMatchObject({ ok: false, error: { status: 403 } });
    expect(await usage.call("getEgressLog", { query: {} }, EgressLogPage)).toMatchObject({ ok: false, error: { status: 403 } });
    expect(await privacy.call("getNetworkMode", {}, NetworkMode)).toMatchObject({ ok: true, value: { localOnly: true } });
    // A malformed toggle from a webview is refused at the relay's boundary and never reaches the settings.
    const writes = settings.writes.length;
    const raw = { postMessage: () => true };
    cleanups.push(relay.attach(raw, PRIVACY_GRANT));
    relay.receive(raw, { type: "network.set", id: "x", localOnly: false, allowHosts: ["not a host"] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settings.writes).toHaveLength(writes);
  }, 60_000);

  it("normalizes settings the way the Core takes them", () => {
    expect(normalizeLocalOnly({ localOnly: "yes", allowHosts: "gpu.lan" })).toEqual({ settings: { localOnly: false, allowHosts: [] }, dropped: [] });
    expect(normalizeLocalOnly({ localOnly: true, allowHosts: [" gpu.lan ", 7, "[::1]", "a/b"] })).toEqual({ settings: { localOnly: true, allowHosts: ["gpu.lan", "[::1]"] }, dropped: ["7", "a/b"] });
  });
});
