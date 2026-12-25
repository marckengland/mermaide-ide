// SPDX-License-Identifier: Apache-2.0

// Each editor group has a selected tab. Only the active group owns command focus.
export const nativeCommandFocusExpression = `(document.querySelector(".monaco-workbench .part.editor .editor-group-container.active .tab.active") ?? document.querySelector(".monaco-workbench .part.statusbar [tabindex]"))`;

export function focusedPickerInput(title) {
  const titleGuard = title === undefined ? "" :
    `if (picker.querySelector(".quick-input-title")?.textContent.trim() !== ${JSON.stringify(title)}) return null;`;
  return `(() => {
    const input = document.activeElement;
    if (!input?.matches(".quick-input-widget input") || !input.getClientRects().length || input.closest("[inert]")) return null;
    const picker = input.closest(".quick-input-widget");
    ${titleGuard}
    return input;
  })()`;
}

/** Locate an exact rendered option and indicate its direction from the active item. */
export function quickPickChoice(label, title, value) {
  const valueGuard = value === undefined ? "" : `if (input.value !== ${JSON.stringify(value)}) return null;`;
  return `(() => {
    const input = ${focusedPickerInput(title)};
    if (!input) return null;
    ${valueGuard}
    const picker = input.closest(".quick-input-widget");
    const matches = [...picker.querySelectorAll(".monaco-list-row")].filter(row => {
      const aria = row.getAttribute("aria-label") ?? "";
      return row.getClientRects().length && (aria === ${JSON.stringify(label)} || aria.startsWith(${JSON.stringify(label + ",")}));
    });
    if (matches.length !== 1) return null;
    const row = matches[0], active = document.getElementById(input.getAttribute("aria-activedescendant"));
    if (row === active) return "ready";
    if (!active?.matches(".monaco-list-row") || active.closest(".quick-input-widget") !== picker) return "down";
    const offset = row.getBoundingClientRect().top - active.getBoundingClientRect().top;
    return offset > 0 ? "down" : offset < 0 ? "up" : null;
  })()`;
}

async function pressWorkbenchKey(workbench, key, code, windowsVirtualKeyCode) {
  for (const type of ["keyDown", "keyUp"]) {
    await workbench.call("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode });
  }
}

export function pressWorkbenchEnter(workbench) {
  return pressWorkbenchKey(workbench, "Enter", "Enter", 13);
}

/** Move toward the uniquely matched option, accepting only after it is active. */
export async function focusQuickPickChoice(workbench, expression) {
  const choice = await workbench.evaluate(expression);
  if (choice === "down") await pressWorkbenchKey(workbench, "ArrowDown", "ArrowDown", 40);
  if (choice === "up") await pressWorkbenchKey(workbench, "ArrowUp", "ArrowUp", 38);
  return choice === "ready";
}

/** Type into the intended native picker and confirm its exact active item. */
export async function chooseQuickPickItem(workbench, waitFor, { title, label, timeout }) {
  const active = quickPickChoice(label, title, label);
  const prepare = `(() => {
    const inputs = [...document.querySelectorAll(".quick-input-widget input")].filter(input =>
      input.getClientRects().length && !input.closest("[inert]") &&
      input.closest(".quick-input-widget").querySelector(".quick-input-title")?.textContent.trim() === ${JSON.stringify(title)});
    if (inputs.length !== 1) return false;
    const input = inputs[0];
    if (document.activeElement !== input) input.focus();
    if (document.activeElement !== input || input.value === ${JSON.stringify(label)}) return false;
    input.select();
    return true;
  })()`;
  return Boolean(await waitFor(async () => {
    if (await workbench.evaluate(prepare)) {
      await workbench.call("Input.insertText", { text: label });
    }
    if (!await focusQuickPickChoice(workbench, active)) return false;
    await pressWorkbenchEnter(workbench);
    return true;
  }, timeout));
}
