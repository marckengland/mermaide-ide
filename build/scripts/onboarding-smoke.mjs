// Task 8.6: drive the native first-run controls in an isolated packaged app profile.
// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chooseQuickPickItem } from "./smoke-quick-pick.mjs";

export function seedOnboardingProfile(home, platform, workspace) {
  const config = platform === "darwin" ? join(home, "Library", "Application Support") : platform === "win32" ? join(home, "AppData", "Roaming") : join(home, ".config");
  const directory = join(config, "Code", "User");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "settings.json"), JSON.stringify({ "editor.fontSize": 14, "editor.minimap.enabled": false }));
  writeFileSync(join(directory, "keybindings.json"), JSON.stringify([{ key: "ctrl+alt+9", command: "editor.action.selectAll" }]));
  mkdirSync(join(workspace, ".kiro", "steering"), { recursive: true });
  writeFileSync(join(workspace, ".kiro", "steering", "onboarding.md"), "---\ninclusion: always\n---\nUse the ordinary project verification commands.\n");
}

export async function verifyOnboarding({ workbench, userDataDir, check, waitFor, runCommand, singleProvider }) {
  const title = () => workbench.evaluate('(() => { const picker = document.querySelector(".quick-input-widget"); const rect = picker?.getBoundingClientRect(); return picker && !picker.inert && rect.width > 0 && rect.height > 0 ? picker.querySelector(".quick-input-title")?.textContent?.trim() ?? "" : ""; })()');
  const choose = async (label, expectedTitle) => {
    const ready = await waitFor(async () => {
      const current = String(await title());
      return current.includes(expectedTitle) ? current : undefined;
    }, 15_000);
    if (!ready) throw new Error(`Onboarding did not reach ${expectedTitle}; current title: ${await title()}`);
    if (!await chooseQuickPickItem(workbench, waitFor, { title: ready, label, timeout: 10_000 })) {
      const state = await workbench.evaluate(`(() => {
        const picker = document.querySelector(".quick-input-widget"), input = picker?.querySelector("input");
        return { title: picker?.querySelector(".quick-input-title")?.textContent?.trim(), focused: document.activeElement === input,
          value: input?.value, active: input?.getAttribute("aria-activedescendant"), rows: [...(picker?.querySelectorAll(".monaco-list-row") ?? [])].map(row => ({id: row.id, label: row.getAttribute("aria-label")})) };
      })()`);
      throw new Error(`Onboarding option is absent: ${label}; expected picker ${ready}; state ${JSON.stringify(state)}`);
    }
  };
  const escape = async () => {
    await workbench.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await workbench.call("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  };
  try {
    await choose("Set up Mermaide", "Welcome to Mermaide");
    check(true, "a clean profile offers first-run setup when the bundled Core becomes healthy");
    await choose("VS Code", "1 of 5: Import an editor profile");
    await choose("Apply reviewed editor import", "Apply the reviewed VS Code profile import?");
    if (singleProvider) {
      await choose(singleProvider.name, "2 of 5: Add and validate providers");
      await choose("Validate the current provider", "Configure " + singleProvider.name);
      await choose("Continue to role presets", "Provider setup");
    } else {
      await choose("Continue without adding a provider", "2 of 5: Add and validate providers");
    }
    const settings = JSON.parse(readFileSync(join(userDataDir, "User", "settings.json"), "utf8"));
    const keys = JSON.parse(readFileSync(join(userDataDir, "User", "keybindings.json"), "utf8"));
    check(settings["editor.fontSize"] === 14 && settings["editor.minimap.enabled"] === false && settings["update.mode"] === "none", "the reviewed native import writes editor preferences while preserving existing Mermaide settings");
    check(keys.some((key) => key.key === "ctrl+alt+9" && key.command === "editor.action.selectAll"), "the reviewed native import writes the selected editor's safe shortcut");
    const roleChoice = singleProvider ? "Use " + singleProvider.model + " for built-in roles" : "Budget";
    await choose(roleChoice, "3 of 5: Choose a role preset");
    // There may be detected user or workspace connectors; none is enabled by this check.
    let connectorSteps = 0;
    for (let count = 0; count < 30; count++) {
      const next = await waitFor(async () => { const value = String(await title()); return value.startsWith("4 of 5:") || value.startsWith("5 of 5:") ? value : undefined; }, 15_000);
      if (String(next).startsWith("5 of 5:")) break;
      if (!next) throw new Error("Onboarding did not advance after role selection.");
      await choose("Keep current connector mode", "4 of 5:");
      connectorSteps++;
    }
    check(connectorSteps > 0, "native setup presents the detected Kiro connector and keeps its current mode by explicit choice");
    await choose("Leave pending config disabled", "5 of 5: Workspace trust and agent config review");
    await choose("Finish setup", "Setup choices are saved.");
    check(Boolean(await waitFor(async () => !(await title()), 10_000)), "native setup completes through real provider, preset, and connector APIs while leaving config approval explicit");
    await runCommand(workbench, "Mermaide: Set Up Mermaide");
    check(Boolean(await waitFor(async () => String(await title()).includes("1 of 5: Import an editor profile"), 10_000)), "Set Up Mermaide can be reopened after completion");
  } finally { await escape(); }
}
