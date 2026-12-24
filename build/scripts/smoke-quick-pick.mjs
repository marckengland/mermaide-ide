// SPDX-License-Identifier: Apache-2.0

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

/** Require the intended rendered option to be the one Enter will accept. */
export function activeQuickPickItem(label, title, value) {
  const valueGuard = value === undefined ? "" : `if (input.value !== ${JSON.stringify(value)}) return false;`;
  return `(() => {
    const input = ${focusedPickerInput(title)};
    if (!input) return false;
    ${valueGuard}
    const picker = input.closest(".quick-input-widget");
    const matches = [...picker.querySelectorAll(".monaco-list-row")].filter(row => {
      const aria = row.getAttribute("aria-label") ?? "";
      return row.getClientRects().length && (aria === ${JSON.stringify(label)} || aria.startsWith(${JSON.stringify(label + ",")}));
    });
    return matches.length === 1 && matches[0] === document.getElementById(input.getAttribute("aria-activedescendant"));
  })()`;
}

export async function pressWorkbenchEnter(workbench) {
  for (const type of ["keyDown", "keyUp"]) {
    await workbench.call("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  }
}

/** Type into the intended native picker and confirm its exact active item. */
export async function chooseQuickPickItem(workbench, waitFor, { title, label, timeout }) {
  const input = focusedPickerInput(title);
  const active = activeQuickPickItem(label, title, label);
  return Boolean(await waitFor(async () => {
    if (await workbench.evaluate(`(${input})?.value === ""`)) {
      await workbench.call("Input.insertText", { text: label });
    }
    if (!await workbench.evaluate(active)) return false;
    await pressWorkbenchEnter(workbench);
    return true;
  }, timeout));
}
