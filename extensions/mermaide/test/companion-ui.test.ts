import { afterEach, expect, it, vi } from "vitest";
import { CompanionStatus, type SessionId } from "@mermaide/protocol";
import type { CoreCall } from "../src/chat/store.ts";
const ui = vi.hoisted(() => ({ commands: new Map<string, () => Promise<unknown>>(), input: vi.fn(), warning: vi.fn(), notice: vi.fn(), clipboard: vi.fn(), panels: [] as { webview: { html: string }; dispose(): void }[] }));
vi.mock("vscode", () => ({
  commands: { registerCommand: (name: string, run: () => Promise<unknown>) => { ui.commands.set(name, run); return { dispose: () => ui.commands.delete(name) }; } },
  window: { showInputBox: ui.input, showWarningMessage: ui.warning, showInformationMessage: ui.notice, showErrorMessage: ui.notice,
    createWebviewPanel: () => { const listeners: (() => void)[] = [], panel = { webview: { html: "" }, onDidDispose: (run: () => void) => { listeners.push(run); return { dispose() {} }; }, dispose: () => { listeners.splice(0).forEach(run => run()); } }; ui.panels.push(panel); return panel; } },
  env: { clipboard: { writeText: ui.clipboard } },
  ViewColumn: { Active: -1 },
  l10n: { t: (text: string, ...args: unknown[]) => text.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])) },
}));
import { registerCompanion } from "../src/companion/ui.ts";
it("copies an active pairing credential only after an explicit native action, and validates phone handoff IDs", async () => {
  let offered = false; const opened: SessionId[] = [];
  ui.input.mockResolvedValue(offer.relayUrl); ui.warning.mockResolvedValue("Copy pairing code");
  const call: CoreCall = async route => { if (route === "pairCompanion") { offered = true; return { ok: true, value: { offer } }; } return { ok: true, value: offered ? { ...off, state: "offered", relayUrl: offer.relayUrl, routeId: offer.routeId, expiresAt: offer.expiresAt } : off }; };
  const controls = registerCompanion({ call, selected: () => null, open: async id => { opened.push(id); }, identity: () => 1 });
  try {
    await ui.commands.get("mermaide.companion.copyCode")!(); expect(ui.clipboard).not.toHaveBeenCalled();
    await ui.commands.get("mermaide.companion.pair")!(); expect(ui.clipboard).not.toHaveBeenCalled();
    await ui.commands.get("mermaide.companion.copyCode")!(); expect(ui.clipboard).toHaveBeenCalledExactlyOnceWith(JSON.stringify(offer));
    const event = { seq: 1, schemaVersion: 1 as const, at: new Date().toISOString(), type: "mermaide.companion.handoff", data: { sessionId: "invalid" } };
    controls.handle(event); const id = ("ses_" + "0".repeat(26)) as SessionId; controls.handle({ ...event, data: { sessionId: id } });
    expect(opened).toEqual([id]);
  } finally { controls.dispose(); }
});

const off = CompanionStatus.parse({ version: 1, state: "off", relayUrl: null, routeId: null, device: null, expiresAt: null, connected: false });
const offer = { version: 1, relayUrl: "https://relay.example", routeId: "a".repeat(64), relayToken: "b".repeat(64), secret: "c".repeat(64), expiresAt: Date.now() + 120_000 };
afterEach(() => { for (const panel of ui.panels.splice(0)) panel.dispose(); ui.commands.clear(); vi.clearAllMocks(); });

it("requires native fingerprint confirmation, then hands off only the existing selected session", async () => {
  const requests: { route: string; request: unknown }[] = [], id = ("ses_" + "0".repeat(26)) as SessionId;
  const pending = { ...off, state: "pending", routeId: offer.routeId, relayUrl: offer.relayUrl, expiresAt: offer.expiresAt, device: { name: "Phone <script>", fingerprint: "1234567890abcdef" } };
  let state: unknown = off;
  const call: CoreCall = async (route, request) => { requests.push({ route, request });
    if (route === "getCompanion") return { ok: true, value: state };
    if (route === "pairCompanion") { state = pending; return { ok: true, value: { offer } }; }
    if (route === "confirmCompanion") { state = { ...pending, state: "paired", expiresAt: null }; return { ok: true, value: state }; }
    return { ok: true, value: state };
  };
  ui.input.mockResolvedValue(offer.relayUrl); ui.warning.mockResolvedValue("Pair phone");
  const controls = registerCompanion({ call, selected: () => id, open: async () => {}, identity: () => 1 });
  try {
    await ui.commands.get("mermaide.companion.pair")!();
    await expect.poll(() => requests.some(entry => entry.route === "confirmCompanion")).toBe(true);
    const confirmed = requests.find(entry => entry.route === "confirmCompanion");
    expect(confirmed?.request).toEqual({ body: { routeId: offer.routeId, fingerprint: pending.device.fingerprint, approved: true } });
    expect(ui.warning.mock.calls.some(call => JSON.stringify(call).includes("1234 5678 90ab cdef"))).toBe(true);
    expect(ui.panels[0]?.webview.html).toContain("default-src 'none'");
    expect(ui.panels[0]?.webview.html).not.toContain("<script>");
    expect(ui.panels[0]?.webview.html).not.toContain(offer.secret);
    await ui.commands.get("mermaide.companion.handoff")!();
    expect(requests).toContainEqual({ route: "handoffCompanion", request: { body: { sessionId: id } } });
    expect(requests.some(entry => entry.route === "createSession" || entry.route === "createTurn")).toBe(false);
  } finally { controls.dispose(); }
});

it("revokes an unconfirmed offer when its QR panel closes and ignores a stale Core confirmation", async () => {
  let identity = 1; const calls: string[] = [];
  const pending = { ...off, state: "pending", relayUrl: offer.relayUrl, routeId: offer.routeId, device: { name: "Phone", fingerprint: "1".repeat(16) }, expiresAt: offer.expiresAt };
  ui.input.mockResolvedValue(offer.relayUrl); ui.warning.mockImplementation(async () => { identity++; return "Pair phone"; });
  let offered = false;
  const call: CoreCall = async route => { calls.push(route); if (route === "pairCompanion") { offered = true; return { ok: true, value: { offer } }; } return { ok: true, value: route === "getCompanion" && offered ? pending : off }; };
  const controls = registerCompanion({ call, selected: () => null, open: async () => {}, identity: () => identity });
  try {
    await ui.commands.get("mermaide.companion.pair")!(); await expect.poll(() => ui.warning.mock.calls.length).toBeGreaterThan(0);
    ui.panels[0]!.dispose(); await controls.idle(); expect(calls).not.toContain("confirmCompanion");
    expect(calls.filter(name => name === "revokeCompanion")).toHaveLength(0);
  } finally { controls.dispose(); }
});

it("revokes a current QR offer on close without a browser message bridge", async () => {
  const calls: string[] = []; ui.input.mockResolvedValue(offer.relayUrl);
  let offered = false;
  const call: CoreCall = async route => { calls.push(route); if (route === "pairCompanion") { offered = true; return { ok: true, value: { offer } }; } return { ok: true, value: offered ? { ...off, state: "offered", routeId: offer.routeId, relayUrl: offer.relayUrl, expiresAt: offer.expiresAt } : off }; };
  const controls = registerCompanion({ call, selected: () => null, open: async () => {}, identity: () => 1 });
  try { await ui.commands.get("mermaide.companion.pair")!(); ui.panels[0]!.dispose(); await controls.idle(); expect(calls).toContain("revokeCompanion"); }
  finally { controls.dispose(); }
});
