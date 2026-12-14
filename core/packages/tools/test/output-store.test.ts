import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Exclusion } from "@mermaide/policy";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
const session = `ses_${"a".repeat(26)}`;
const anotherSession = `ses_${"b".repeat(26)}`;
const large = Array.from({ length: 2_000 }, (_, index) => `line ${index}: ${"word ".repeat(8)}`).join("\n");
async function setup() {
  const { ToolOutputStore } = await import("../src/output-store.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-output-"))); roots.push(root);
  const workspace = join(root, "workspace"); mkdirSync(workspace);
  const directory = join(root, "private", "tool-output");
  let allowed = true;
  const store = new ToolOutputStore({ directory, workspace, redact: (text) => text.replaceAll("SECRET", "[redacted]"), readAccess: () => ({ allowed }) });
  return { root, workspace, directory, store, deny: () => { allowed = false; } };
}

it("keeps small redacted outputs inline and archives large outputs immutably with bounded previews", async () => {
  const s = await setup();
  expect(await s.store.capture({ sessionId: session, callId: "call-1", output: "small SECRET" })).toEqual({ output: "small [redacted]" });
  const captured = await s.store.capture({ sessionId: session, callId: "call-2", output: `SECRET\n${large}\nlast line` });
  expect(captured.outputId).toMatch(/^out_[a-f0-9]{32}$/);
  expect(captured.output).toContain(captured.outputId);
  expect(captured.output).toContain("[redacted]"); expect(captured.output).toContain("last line");
  expect(captured.output).not.toContain("line 1000:"); expect(captured.output).not.toContain("SECRET");
  const again = await s.store.capture({ sessionId: session, callId: "call-3", output: large });
  expect(again.outputId).not.toBe(captured.outputId);
  const sessions = readdirSync(s.directory);
  const files = sessions.flatMap((folder) => readdirSync(join(s.directory, folder)).map((file) => join(s.directory, folder, file)));
  expect(files.some((file) => readFileSync(file, "utf8").includes("SECRET"))).toBe(false);
  expect(files.some((file) => readFileSync(file, "utf8").includes(large))).toBe(true);
  if (process.platform !== "win32") { expect(statSync(s.directory).mode & 0o777).toBe(0o700); for (const file of files) expect(statSync(file).mode & 0o777).toBe(0o600); }
});

it("queries immutable originals by session with bounded head, tail, literal grep and safe JSON paths", async () => {
  const s = await setup();
  const captured = await s.store.capture({ sessionId: session, callId: "call-1", output: large });
  const id = captured.outputId!;
  expect((await s.store.query(session, { id, operation: "head", lines: 2 })).text).toContain("line 0:");
  expect((await s.store.query(session, { id, operation: "tail", lines: 1 })).text).toContain("line 1999:");
  expect((await s.store.query(session, { id, operation: "grep", pattern: "line 123:" })).text).toContain("line 123:");
  expect((await s.store.query(session, { id, operation: "grep", pattern: "(a+)+$" })).text).toBe("");
  await expect(s.store.query(anotherSession, { id, operation: "head" })).rejects.toThrow();
  await expect(s.store.query(session, { id: "../../outside", operation: "head" })).rejects.toThrow();
  const json = await s.store.capture({ sessionId: session, callId: "json", output: JSON.stringify({ padding: large, data: [{ value: "SECRET" }] }) });
  expect((await s.store.query(session, { id: json.outputId!, operation: "json", path: "$.data[0].value" })).text).toBe('"[redacted]"');
  await expect(s.store.query(session, { id: json.outputId!, operation: "json", path: "$.__proto__.constructor" })).rejects.toThrow();
});

it("rechecks current source admission and refuses outside symlinks or incomplete provenance", async () => {
  const s = await setup(); writeFileSync(join(s.workspace, "source.txt"), "source");
  const captured = await s.store.capture({ sessionId: session, callId: "source", output: large, sourcePaths: ["source.txt"] });
  s.deny();
  await expect(s.store.query(session, { id: captured.outputId!, operation: "head" })).rejects.toThrow();
  const outside = join(s.root, "outside.txt"); writeFileSync(outside, "source"); symlinkSync(outside, join(s.workspace, "outside-link"));
  await expect(s.store.capture({ sessionId: session, callId: "outside", output: large, sourcePaths: ["outside-link"] })).rejects.toThrow();
  const unknown = await s.store.capture({ sessionId: session, callId: "unknown", output: large, provenanceComplete: false });
  await expect(s.store.query(session, { id: unknown.outputId!, operation: "head" })).rejects.toThrow();
});

it("bounds scan windows and response sizes while retaining query access to the rest", async () => {
  const s = await setup();
  const captured = await s.store.capture({ sessionId: session, callId: "large", output: large });
  const first = await s.store.query(session, { id: captured.outputId!, operation: "head", limit: 100 });
  expect(first.truncated).toBe(true); expect(first.nextOffset).toBeGreaterThan(0);
  const next = await s.store.query(session, { id: captured.outputId!, operation: "head", offset: first.nextOffset!, limit: 100 });
  expect(next.text).not.toBe(first.text);
  await expect(s.store.query(session, { id: captured.outputId!, operation: "head", limit: 10_000_000 })).rejects.toThrow();
});

it("permits unknown-source logs only while the complete admission epoch is unchanged", async () => {
  const { ToolOutputStore } = await import("../src/output-store.ts");
  const s = await setup();
  let epoch = { identity: "first", complete: true };
  const store = new ToolOutputStore({ directory: s.directory, workspace: s.workspace, readAccess: () => ({ allowed: true }), redact: (text) => text, admissionIdentity: () => epoch });
  const captured = await store.capture({ sessionId: session, callId: "shell", output: large, provenanceComplete: false, admissionIdentity: epoch });
  expect((await store.query(session, { id: captured.outputId!, operation: "head", lines: 1 })).text).toContain("line 0:");
  epoch = { identity: "changed", complete: true };
  await expect(store.query(session, { id: captured.outputId!, operation: "head" })).rejects.toThrow();
  epoch = { identity: "first", complete: false };
  await expect(store.query(session, { id: captured.outputId!, operation: "head" })).rejects.toThrow();
});

it("denies unknown-source outputs when admission rules changed during execution or no pre-run proof exists", async () => {
  const { ToolOutputStore } = await import("../src/output-store.ts");
  const s = await setup();
  let epoch = { identity: "before", complete: true };
  const store = new ToolOutputStore({ directory: s.directory, workspace: s.workspace, readAccess: () => ({ allowed: true }), redact: (text) => text, admissionIdentity: () => epoch });
  const proof = store.admissionIdentity();
  epoch = { identity: "after", complete: true };
  const changed = await store.capture({ sessionId: session, callId: "changed", output: large, provenanceComplete: false, admissionIdentity: proof });
  await expect(store.query(session, { id: changed.outputId!, operation: "head" })).rejects.toThrow();
  const missing = await store.capture({ sessionId: session, callId: "missing", output: large, provenanceComplete: false });
  await expect(store.query(session, { id: missing.outputId!, operation: "head" })).rejects.toThrow();
});

it("lists actual immutable session artifact IDs after a restart and fails closed on corrupt records", async () => {
  const { ToolOutputStore } = await import("../src/output-store.ts");
  const s = await setup();
  const first = await s.store.capture({ sessionId: session, callId: "first", output: large });
  const second = await s.store.capture({ sessionId: session, callId: "second", output: large });
  const restarted = new ToolOutputStore({ directory: s.directory, workspace: s.workspace, readAccess: () => ({ allowed: true }), redact: (text) => text });
  expect(restarted.ids(session)).toEqual([first.outputId!, second.outputId!].sort());
  expect(restarted.ids(anotherSession)).toEqual([]);
  const folder = join(s.directory, readdirSync(s.directory)[0]!);
  writeFileSync(join(folder, `${first.outputId}.json`), "corrupt");
  expect(() => restarted.ids(session)).toThrow();
});

it("retains declared source aliases and rechecks both alias policy and current symlink containment", async () => {
  const { ToolOutputStore } = await import("../src/output-store.ts");
  const s = await setup(); writeFileSync(join(s.workspace, "source.txt"), "source"); symlinkSync(join(s.workspace, "source.txt"), join(s.workspace, "alias.txt"));
  let denied = "";
  const store = new ToolOutputStore({ directory: s.directory, workspace: s.workspace, readAccess: (file) => ({ allowed: file !== denied }), redact: (text) => text });
  const captured = await store.capture({ sessionId: session, callId: "alias", output: large, sourcePaths: ["alias.txt"] });
  denied = join(s.workspace, "alias.txt");
  await expect(store.query(session, { id: captured.outputId!, operation: "head" })).rejects.toThrow();
  denied = ""; unlinkSync(join(s.workspace, "alias.txt")); writeFileSync(join(s.root, "outside.txt"), "source"); symlinkSync(join(s.root, "outside.txt"), join(s.workspace, "alias.txt"));
  await expect(store.query(session, { id: captured.outputId!, operation: "head" })).rejects.toThrow();
});

it("returns the last content line when a stored log ends with a newline", async () => {
  const s = await setup();
  const saved = await s.store.capture({ sessionId: session, callId: "log", output: large + "\n" });
  expect((await s.store.query(session, { id: saved.outputId!, operation: "tail", lines: 1 })).text).toContain("line 1999:");
});

it("fails closed instead of silently truncating an oversized artifact inventory", async () => {
  const s = await setup(); await s.store.capture({ sessionId: session, callId: "inventory", output: large });
  const folder = join(s.directory, readdirSync(s.directory)[0]!);
  for (let index = 0; index < 10_001; index++) writeFileSync(join(folder, `orphan-${index}`), "");
  expect(() => s.store.ids(session)).toThrow("bounded scan");
});

it("leaves small already-admitted inline results independent of later source availability", async () => {
  const s = await setup(); s.deny();
  expect(await s.store.capture({ sessionId: session, callId: "small", output: "already read", sourcePaths: ["removed-after-read.txt"] })).toEqual({ output: "already read" });
});

it("keeps Unicode intact across bounded byte-window pagination", async () => {
  const s = await setup(); const original = "語".repeat(3000);
  const saved = await s.store.capture({ sessionId: session, callId: "unicode", output: original });
  const first = await s.store.query(session, { id: saved.outputId!, operation: "head", limit: 10 });
  const second = await s.store.query(session, { id: saved.outputId!, operation: "head", offset: first.nextOffset!, limit: 10 });
  expect(first.text + second.text).toBe(original.slice(0, 6));
});

it("refreshes real exclusion rules before querying known sources even if their timestamps were preserved", async () => {
  const { ToolOutputStore } = await import("../src/output-store.ts");
  const s = await setup(); const rule = join(s.workspace, ".mermaideignore");
  writeFileSync(rule, "privateA.txt\n"); utimesSync(rule, 1_700_000_000, 1_700_000_000); writeFileSync(join(s.workspace, "privateB.txt"), "source");
  const exclusion = new Exclusion({ workspace: s.workspace });
  const store = new ToolOutputStore({ directory: s.directory, workspace: s.workspace, readAccess: (file) => ({ allowed: !exclusion.excluded(file).excluded }), redact: (text) => text, admissionIdentity: () => exclusion.admissionIdentity() });
  const saved = await store.capture({ sessionId: session, callId: "source", output: large, sourcePaths: ["privateB.txt"] });
  const stat = statSync(rule); writeFileSync(rule, "privateB.txt\n"); utimesSync(rule, stat.atime, stat.mtime);
  await expect(store.query(session, { id: saved.outputId!, operation: "head" })).rejects.toThrow();
});
