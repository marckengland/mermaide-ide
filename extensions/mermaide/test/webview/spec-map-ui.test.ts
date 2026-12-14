import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Webview } from "vscode";
import { TaskReceipt, type SpecMapSnapshot, type SpecMapNavigation, type HostToWebview } from "@mermaide/protocol";
import { afterEach, expect, it, vi } from "vitest";
import type { CoreCall } from "../../src/chat/store.ts";
import type { PanelSpec } from "../../src/webviews/panels.ts";

const ui = vi.hoisted(() => ({ commands: new Map<string, (argument?: unknown) => unknown>(), buffers: new Map<string, string>(), opened: [] as string[], shown: [] as { document: { uri: { fsPath: string } }; options: unknown }[] }));
vi.mock("vscode", () => ({
  l10n: { t: (message: string) => message },
  commands: { registerCommand: (id: string, callback: (argument?: unknown) => unknown) => { ui.commands.set(id, callback); return { dispose: () => { ui.commands.delete(id); } }; } },
  Uri: { file: (fsPath: string) => ({ fsPath }) },
  ViewColumn: { Beside: -2 },
  Range: class {
    readonly start: { line: number; character: number };
    readonly end: { line: number; character: number };
    constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number) { this.start = { line: startLine, character: startCharacter }; this.end = { line: endLine, character: endCharacter }; }
  },
  workspace: { openTextDocument: async (uri: { fsPath: string }) => {
    ui.opened.push(uri.fsPath);
    const text = ui.buffers.get(uri.fsPath) ?? readFileSync(uri.fsPath, "utf8");
    const lines = text.split("\n");
    return { uri, getText: () => text, lineCount: lines.length, lineAt: (line: number) => ({ text: lines[line] }) };
  } },
  window: { showTextDocument: async (document: { uri: { fsPath: string } }, options: unknown) => { ui.shown.push({ document, options }); } },
}));

import { openMapSource, registerSpecMap } from "../../src/specs/map-ui.ts";
import { connectHost } from "../../webview/shared/host.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); ui.commands.clear(); ui.buffers.clear(); ui.opened = []; ui.shown = []; });
function setup() {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-map-ui-")));
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
  const file = ".mermaide/specs/demo/requirements.md";
  const content = "# Requirements\n\nCriterion first\nCriterion last\n";
  mkdirSync(join(workspace, ".mermaide/specs/demo"), { recursive: true }); writeFileSync(join(workspace, file), content);
  const source = { file, line: 2, endLine: 3, sha256: createHash("sha256").update(content).digest("hex") };
  const at = "2026-11-02T00:00:00.000Z";
  const receipt = TaskReceipt.parse({ spec: "demo", root: ".mermaide/specs", task: "1", title: "Work", executor: "mermaide", outcome: "passed", sessionId: `ses_${"a".repeat(26)}`, model: null, role: null, modelSource: "none", attempts: 1, maxAttempts: 1, attemptResults: [], verification: "passed", changedFiles: [], hooks: { pre: { decision: "run", reason: null, hooks: [] }, post: null }, reason: null, attentionId: null, startedAt: at, at, durationMs: 1 });
  const snapshot: SpecMapSnapshot = { spec: "demo", root: ".mermaide/specs", snapshotId: "a".repeat(64), generatedAt: at, omitted: { nodes: 0, edges: 0 }, nodes: [
    { id: "criterion:1.1", kind: "criterion", label: "1.1", state: "unverified", reason: "Unmapped", source, receipt: null, details: null },
    { id: "evidence:1", kind: "evidence", label: "Test", state: "verified", reason: "Current", source: null, receipt: { task: "1", startedAt: at }, details: { command: "npm test", platform: "darwin arm64", at, outcome: "passed" } },
  ], edges: [
    { id: "evidence-edge:1", from: "criterion:1.1", to: "evidence:1", kind: "evidence", label: "Checks", source: null },
    { id: "declared:1", from: "criterion:1.1", to: "criterion:1.1", kind: "declared", label: "Declared", source: { ...source, line: 1, endLine: 2 } },
  ] };
  let excluded: string | null = null;
  let receipts = [receipt];
  const calls: { route: string; request: unknown }[] = [];
  const call: CoreCall = async (route, request) => {
    calls.push({ route, request });
    if (route === "getSpecMap") return { ok: true, value: snapshot };
    if (route === "checkExclusion") return { ok: true, value: { results: [{ path: file, excluded, ignored: false }] } };
    if (route === "listTaskReceipts") return { ok: true, value: { receipts } };
    return { ok: false, error: { status: 404, code: "not_found", message: "Unknown route" } };
  };
  const panels: PanelSpec[] = [];
  const shownReceipts: unknown[] = [];
  const registration = registerSpecMap({ workspace, call, panels: { show: (panel) => { panels.push(panel); } }, showReceipt: async (value, identity) => { shownReceipts.push({ value, identity }); } }); cleanups.push(() => registration.dispose());
  const command = ui.commands.get("mermaide.specs.map")!;
  const message = { type: "specMap.open", id: "open-1", spec: "demo", query: { root: ".mermaide/specs" as const }, snapshotId: snapshot.snapshotId, targetId: "criterion:1.1" };
  const send = async (raw: unknown) => {
    const postMessage = vi.fn(async (_message: unknown) => true);
    const handled = panels.at(-1)!.onMessage!({ postMessage } as unknown as Webview, raw);
    if (handled) await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
    return { handled, replies: postMessage.mock.calls.map(([reply]) => reply) };
  };
  return { workspace, file, content, source, receipt, snapshot, registration, command, panels, message, send, calls, shownReceipts, exclude: () => { excluded = "Excluded"; }, receipts: (values: typeof receipts) => { receipts = values; } };
}

it("registers a palette command with only read routes and disposes it", () => {
  const s = setup(); s.command();
  expect(s.panels[0]).toMatchObject({ entry: "spec-map", viewType: "mermaide.specMap" });
  expect(s.panels[0]!.initial).toBeUndefined();
  expect(s.panels[0]!.grant).toEqual({ routes: new Set(["listSpecs", "getSpecMap"]) });
  s.registration.dispose(); expect(ui.commands.has("mermaide.specs.map")).toBe(false);
});

it.each([{ spec: { id: "demo", root: ".kiro/specs" } }, { spec: { id: "demo", root: ".mermaide/specs" }, task: { id: "2.1" } }])("preserves the context root and task in the panel initial state (%j)", (argument) => {
  const s = setup(); s.command(argument);
  expect(s.panels[0]!.initial).toEqual({ spec: "demo", query: { root: argument.spec.root, ...("task" in argument ? { task: argument.task.id } : {}) } });
});

it("handles a valid navigation message through the real command and VS Code source range", async () => {
  const s = setup(); s.command();
  expect((await s.send(s.message)).replies).toEqual([{ type: "result", id: "open-1", result: { ok: true, value: null } }]);
  expect(ui.opened).toEqual([join(s.workspace, s.file)]);
  expect(ui.shown).toEqual([{ document: expect.objectContaining({ uri: { fsPath: join(s.workspace, s.file) } }), options: { selection: { start: { line: 2, character: 0 }, end: { line: 3, character: "Criterion last".length } }, preview: true, viewColumn: -2, preserveFocus: true } }]);
  expect(s.calls[0]).toEqual({ route: "getSpecMap", request: { params: { id: "demo" }, query: s.message.query } });
});

it("opens the declared edge's own exact editor range", async () => {
  const s = setup(); s.command();
  expect((await s.send({ ...s.message, targetId: "declared:1" })).replies[0]).toMatchObject({ result: { ok: true } });
  expect(ui.shown[0]!.options).toEqual({ selection: { start: { line: 1, character: 0 }, end: { line: 2, character: "Criterion first".length } }, preview: true });
});

it("rejects a source range beyond the editor document", async () => {
  const s = setup(); s.command(); s.snapshot.nodes[0]!.source!.endLine = 20;
  expect((await s.send(s.message)).replies[0]).toMatchObject({ result: { ok: false, error: { message: expect.stringContaining("source location changed") } } });
  expect(ui.shown).toEqual([]);
});

it.each(["forged-id", "arbitrary-path", "stale-snapshot", "excluded", "unsaved-buffer"])("refuses %s at the host boundary", async (kind) => {
  const s = setup(); s.command();
  let message: unknown = s.message;
  if (kind === "forged-id") message = { ...s.message, targetId: "unknown-node" };
  if (kind === "arbitrary-path") message = { ...s.message, file: "/etc/passwd" };
  if (kind === "stale-snapshot") message = { ...s.message, snapshotId: "b".repeat(64) };
  if (kind === "excluded") s.exclude();
  if (kind === "unsaved-buffer") ui.buffers.set(join(s.workspace, s.file), "unsaved content");
  expect((await s.send(message)).replies[0]).toMatchObject({ type: "result", id: "open-1", result: { ok: false } });
  expect(ui.shown).toEqual([]);
  if (kind !== "unsaved-buffer") expect(ui.opened).toEqual([]);
  if (kind === "arbitrary-path") expect(s.calls).toEqual([]);
});

it("does not consume unrelated panel messages", async () => {
  const s = setup(); s.command();
  expect(await s.send({ type: "ready" })).toEqual({ handled: false, replies: [] });
  expect(s.calls).toEqual([]);
});

it("refuses an outside symlink with identical source bytes before VS Code opens it", async () => {
  const s = setup(); s.command();
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-map-ui-outside-"))); cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "same.md"), s.content); symlinkSync(join(outside, "same.md"), join(s.workspace, "link.md"));
  s.snapshot.nodes[0]!.source!.file = "link.md";
  expect((await s.send(s.message)).replies[0]).toMatchObject({ result: { ok: false, error: { message: expect.stringContaining("outside") } } });
  expect(ui.opened).toEqual([]); expect(ui.shown).toEqual([]);
  await expect(openMapSource(s.workspace, { ...s.source, file: "link.md" })).rejects.toThrow("outside");
  expect(ui.opened).toEqual([]);
});

it.each(["evidence:1", "evidence-edge:1"])("opens a receipt via %s with verification details", async (targetId) => {
  const s = setup(); s.command();
  expect((await s.send({ ...s.message, targetId })).replies[0]).toMatchObject({ result: { ok: true } });
  expect(s.shownReceipts).toEqual([{ value: s.receipt, identity: s.snapshot.nodes[1]!.details }]);
  expect(s.calls.at(-1)).toEqual({ route: "listTaskReceipts", request: { params: { id: "demo" }, query: { root: ".mermaide/specs", task: "1" } } });
  expect(ui.opened).toEqual([]);
});

it.each(["evidence:1", "evidence-edge:1"])("refuses a same-task same-time receipt from another root via %s", async (targetId) => {
  const s = setup(); s.command(); s.receipts([{ ...s.receipt, root: ".kiro/specs" }]);
  expect((await s.send({ ...s.message, targetId })).replies[0]).toMatchObject({ result: { ok: false } });
  expect(s.shownReceipts).toEqual([]);
});

it("opens the targeted session when task and start time match multiple receipts", async () => {
  const s = setup(); s.command();
  const selected = TaskReceipt.parse({ ...s.receipt, sessionId: `ses_${"b".repeat(26)}` });
  s.receipts([s.receipt, selected]);
  s.snapshot.nodes[1]!.receipt = { ...s.snapshot.nodes[1]!.receipt!, sessionId: selected.sessionId };
  expect((await s.send({ ...s.message, targetId: "evidence:1" })).replies[0]).toMatchObject({ result: { ok: true } });
  expect(s.shownReceipts).toEqual([{ value: selected, identity: s.snapshot.nodes[1]!.details }]);
});

it("refuses an ambiguous receipt target without a session identity", async () => {
  const s = setup(); s.command();
  const another = TaskReceipt.parse({ ...s.receipt, sessionId: `ses_${"b".repeat(26)}` });
  s.receipts([s.receipt, another]);
  expect((await s.send({ ...s.message, targetId: "evidence:1" })).replies[0]).toMatchObject({ result: { ok: false } });
  expect(s.shownReceipts).toEqual([]);
});

it.each(["criterion:1.1", "forged-target"])("completes %s through the real webview host message parser", async (targetId) => {
  const s = setup(); s.command();
  const target = new EventTarget();
  const envelopes: HostToWebview[] = [];
  const port = { postMessage: (message: HostToWebview) => {
    envelopes.push(structuredClone(message));
    queueMicrotask(() => target.dispatchEvent(new MessageEvent("message", { data: structuredClone(message) })));
    return true;
  } };
  const channel = connectHost({ postMessage: (message) => { s.panels[0]!.onMessage!(port as unknown as Webview, structuredClone(message)); } }, target);
  const input: SpecMapNavigation = { spec: s.message.spec, query: s.message.query, snapshotId: s.message.snapshotId, targetId };
  vi.useFakeTimers();
  try {
    let result: unknown;
    void channel.openSpecMapTarget!(input).then((value) => { result = value; });
    await vi.waitFor(() => expect(result).toMatchObject({ ok: targetId === "criterion:1.1" }));
    expect(envelopes[0]).toMatchObject({ type: "result", id: "r1", result: { ok: targetId === "criterion:1.1" } });
  } finally {
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
  }
});
