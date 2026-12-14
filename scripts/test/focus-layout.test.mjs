import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

function native(storage, state, toggles = []) {
  const patch = readFileSync(new URL("../../build/patches/20-layout-focus.patch", import.meta.url), "utf8");
  const added = patch.split("\n").filter(line => line.startsWith("+") && !line.startsWith("+++")).map(line => line.slice(1)).join("\n");
  const code = added.slice(added.indexOf("// Mermaide Focus:"));
  const menus = [], commands = new Map(), parts = { SIDEBAR_PART: "sidebar", AUXILIARYBAR_PART: "aux", PANEL_PART: "panel", ACTIVITYBAR_PART: "activity" };
  const layout = { isVisible: part => state.parts[part], setPartHidden: (hidden, part) => { state.parts[part] = !hidden; } };
  let maximizedGroup = state.activeGroup ?? 2;
  const groups = { groups: [{ id: 1 }, { id: 2 }], get activeGroup() { return { id: state.activeGroup ?? 2 }; }, mainPart: { hasMaximizedGroup: () => state.maximized }, getSize: group => state.reportMaximizedDimensions && state.maximized ? { width: group.id === maximizedGroup ? Object.values(state.sizes).reduce((sum, size) => sum + size.width, 0) : 0, height: 600 } : state.sizes[group.id], setSize: (group, size) => { state.sizes[group.id] = { width: size.width, height: size.height }; }, toggleMaximizeGroup: group => { toggles.push(group.id); state.maximized = !state.maximized; if (state.maximized) maximizedGroup = group.id; } };
  const services = { layout, groups, storage: { get: key => storage.get(key), store: (key, value) => storage.set(key, value), remove: key => storage.delete(key) } };
  vm.runInNewContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, { CommandsRegistry: { registerCommand: (id, handler) => commands.set(id, handler) }, MenuRegistry: { appendMenuItem: (id, item) => menus.push({ id, item }) }, MenuId: { LayoutControlMenu: 1 }, ContextKeyExpr: { equals() {}, has() {} }, Codicon: { layout: {} }, localize: (_, value) => value, Parts: parts, IWorkbenchLayoutService: "layout", IEditorGroupsService: "groups", IStorageService: "storage", StorageScope: { WORKSPACE: 1 }, StorageTarget: { MACHINE: 1 } });
  const accessor = { get: key => services[key] }, run = active => commands.get("_mermaide.focus.layout")(accessor, active);
  run.capture = () => commands.get("_mermaide.focus.capture")(accessor);
  run.menus = menus;
  return run;
}
test("native Focus captures exact visibility and group sizes and restores them after reload", () => {
  const storage = new Map(), state = { parts: { sidebar: true, aux: false, panel: true, activity: true }, sizes: { 1: { width: 500, height: 600 }, 2: { width: 300, height: 600 } }, maximized: false };
  const before = structuredClone(state), run = native(storage, state);
  run(true); run(true); assert.deepEqual(Object.values(state.parts), [false, false, false, false]); assert.equal(state.maximized, true); assert.equal(storage.size, 1);
  native(storage, state)(false); assert.deepEqual(state, before); assert.equal(storage.size, 0); run(false); assert.deepEqual(state, before);
});

test("captures before chat reveal and restores the original maximized group", () => {
  const storage = new Map(), toggles = [], state = { parts: { sidebar: true, aux: false, panel: true, activity: true }, sizes: { 1: { width: 500, height: 600 }, 2: { width: 300, height: 600 } }, maximized: true, activeGroup: 1 };
  const before = structuredClone(state.sizes), run = native(storage, state, toggles);
  run.capture();
  // Revealing a chat in another group can unmaximize and resize the classic layout.
  state.maximized = false; state.activeGroup = 2; state.sizes[1].width = 100;
  run(true); run(false);
  assert.deepEqual(state.sizes, before); assert.equal(state.maximized, true); assert.equal(toggles.at(-1), 1); assert.equal(storage.size, 0);
});

test("retains the underlying unequal split when maximized groups report hidden zero widths", () => {
  const storage = new Map(), state = { parts: { sidebar: true, aux: false, panel: true, activity: true }, sizes: { 1: { width: 530, height: 600 }, 2: { width: 270, height: 600 } }, maximized: true, activeGroup: 1, reportMaximizedDimensions: true };
  const before = structuredClone(state.sizes), run = native(storage, state);
  run.capture(); state.maximized = false; state.activeGroup = 2; run(true); run(false);
  // The same sizes must remain after the user leaves the restored maximized view.
  state.maximized = false; assert.deepEqual(state.sizes, before);
});

test("registers Focus as a primary title-bar layout action rather than an overflow action", () => {
  const run = native(new Map(), {});
  // titlebarPart.ts passes exactly this group predicate to fillInActionBarActions.
  const primaryLayoutActions = run.menus.filter(menu => menu.id === 1 && menu.item.group === "navigation");
  assert.equal(primaryLayoutActions.filter(menu => menu.item.command.id === "mermaide.focus.toggle").length, 1);
});
