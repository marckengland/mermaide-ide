import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

function fixture() {
  const patch = readFileSync(new URL("../../build/patches/20-layout-notifications.patch", import.meta.url), "utf8");
  const added = patch.split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++")).map((line) => line.slice(1)).join("\n");
  const start = added.indexOf("CommandsRegistry.registerCommand("); assert.ok(start >= 0);
  let command, focused = false, enabled = true, clicked = false;
  const notices = [], focusCalls = [];
  const tokens = { IConfigurationService: "config", IHostService: "host", INativeHostService: "native" };
  vm.runInNewContext(ts.transpile(added.slice(start), { target: ts.ScriptTarget.ES2022 }), { ...tokens, CommandsRegistry: { registerCommand(id, run) { assert.equal(id, "_mermaide.notifications.show"); command = run; } }, localize: (_key, text) => text });
  const accessor = { get: (token) => token === "config" ? { getValue: () => enabled } : token === "host" ? { get hasFocus() { return focused; }, focus: async () => focusCalls.push(true) } : { showToast: async (notice) => { notices.push(notice); return { supported: true, clicked }; } } };
  return { run: (value) => command(accessor, value), notices, focusCalls, focus: () => { focused = true; }, disable: () => { enabled = false; }, click: () => { clicked = true; } };
}
test("native bridge accepts only bounded generic events and never forwards source text", async () => {
  const f = fixture(); f.click(); const result = await f.run({ kind: "attention", key: "attention:fixture" });
  assert.equal(result.clicked, true); assert.equal(f.notices.length, 1); assert.equal(f.focusCalls.length, 1);
  assert.equal(f.notices[0].title, "Mermaide"); assert.equal(f.notices[0].body, "A Mermaide session needs your attention.");
  for (const value of [{ kind: "attention", key: "a", body: "private" }, { kind: "execute", key: "a" }, { kind: "complete", key: "x".repeat(201) }, null]) await f.run(value);
  assert.equal(f.notices.length, 1);
});
test("native bridge rechecks focus and the user preference", async () => {
  const focused = fixture(); focused.focus(); await focused.run({ kind: "complete", key: "turn:a" }); assert.equal(focused.notices.length, 0);
  const disabled = fixture(); disabled.disable(); await disabled.run({ kind: "complete", key: "turn:a" }); assert.equal(disabled.notices.length, 0);
});
