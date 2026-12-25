// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { chooseQuickPickItem, nativeCommandFocusExpression, quickPickChoice } from "../../build/scripts/smoke-quick-pick.mjs";

function pickerFixture() {
  const picker = {
    querySelector: () => ({ textContent: "Review changes" }),
    querySelectorAll: () => rows,
  };
  const row = (id, label, top) => ({
    id,
    getAttribute: key => key === "aria-label" ? label : null,
    getClientRects: () => [{ top, width: 100, height: 20 }],
    getBoundingClientRect: () => ({ top }),
    matches: selector => selector === ".monaco-list-row",
    closest: () => picker,
  });
  const rows = [
    row("all", "Mermaide: Accept All Changes of the Turn", 0),
    row("one", "Mermaide: Accept Change, Option+Command+Y", 20),
    row("other", "Mermaide: Accept Changed File", 40),
  ];
  let active = "all";
  const input = {
    value: "Mermaide: Accept Change",
    matches: selector => selector === ".quick-input-widget input",
    getClientRects: () => [{ width: 100, height: 20 }],
    closest: selector => selector === "[inert]" ? null : picker,
    getAttribute: key => key === "aria-activedescendant" ? active : null,
    focus: () => { document.activeElement = input; },
    select: () => { input.selected = true; },
  };
  const document = { activeElement: input, getElementById: id => rows.find(item => item.id === id), querySelectorAll: () => [input] };
  const evaluate = expression => runInNewContext(expression, { document });
  return { rows, row, input, evaluate, active: id => { active = id; }, blur: () => { document.activeElement = { matches: () => false }; } };
}

test("an exact command must be active even if a similarly named command is ranked first", () => {
  const f = pickerFixture(), choice = quickPickChoice("Mermaide: Accept Change", "Review changes", f.input.value);
  assert.equal(f.evaluate(choice), "down");
  f.active("other");
  assert.equal(f.evaluate(choice), "up");
  f.active("one");
  assert.equal(f.evaluate(choice), "ready");
  assert.equal(f.evaluate(quickPickChoice("Mermaide: Accept Change", "Wrong picker")), null);
  f.input.value = "different query";
  assert.equal(f.evaluate(choice), null);
  f.input.value = "Mermaide: Accept Change";
  f.rows.push(f.row("duplicate", "Mermaide: Accept Change", 60));
  assert.equal(f.evaluate(choice), null, "ambiguous matches cannot be accepted");
});

test("a picker sends Enter only after keyboard navigation has selected the exact item", async () => {
  const f = pickerFixture(), events = [];
  f.input.value = "";
  const workbench = {
    evaluate: async expression => f.evaluate(expression),
    async call(method, params) {
      if (method === "Input.insertText") { f.input.value = params.text; return; }
      if (params.type !== "keyDown") return;
      events.push(params.key);
      if (params.key === "ArrowDown") f.active("one");
    },
  };
  const waitFor = async probe => {
    for (let i = 0; i < 3; i++) if (await probe()) return true;
    return false;
  };
  assert.equal(await chooseQuickPickItem(workbench, waitFor, { title: "Review changes", label: "Mermaide: Accept Change", timeout: 5000 }), true);
  assert.deepEqual(events, ["ArrowDown", "Enter"]);
});

test("a visible exact-title picker regains focus and replaces a stale filter before accepting", async () => {
  const f = pickerFixture(), events = [];
  f.input.value = "previous choice";
  f.blur();
  const workbench = {
    evaluate: async expression => f.evaluate(expression),
    async call(method, params) {
      if (method === "Input.insertText") {
        assert.equal(f.input.selected, true);
        f.input.value = params.text;
        events.push("filter");
      } else if (params.type === "keyDown") {
        events.push(params.key);
        if (params.key === "ArrowDown") f.active("one");
      }
    },
  };
  const waitFor = async probe => {
    for (let i = 0; i < 3; i++) if (await probe()) return true;
    return false;
  };
  const choice = { title: "Wrong picker", label: "Mermaide: Accept Change", timeout: 5000 };
  assert.equal(await chooseQuickPickItem(workbench, waitFor, choice), false);
  assert.deepEqual(events, []);
  assert.equal(await chooseQuickPickItem(workbench, waitFor, { ...choice, title: "Review changes" }), true);
  assert.deepEqual(events, ["filter", "ArrowDown", "Enter"]);
});

test("palette recovery focuses the active editor group before falling back to the status bar", () => {
  const active = {}, status = {};
  let current = active;
  const document = { querySelector: selector => {
    if (selector === ".monaco-workbench .part.editor .editor-group-container.active .tab.active") return current;
    if (selector === ".monaco-workbench .part.statusbar [tabindex]") return status;
    throw Error("Unexpected focus selector");
  } };
  assert.equal(runInNewContext(nativeCommandFocusExpression, { document }), active);
  current = null;
  assert.equal(runInNewContext(nativeCommandFocusExpression, { document }), status);
});
