import { writeFileSync } from "node:fs";
import { join } from "node:path";

/** Drives the packaged native toggle and artifact controls against the real isolated Core. */
export async function verifyFocus({ workbench, workspace, platform, check, waitFor, runCommand, connectWebview, mouseClick, modelCalls }) {
  const before = modelCalls(), file = "focus-retained.txt", savedText = "Retained editor fixture\n";
  writeFileSync(join(workspace, file), savedText);
  const key = async (key, code, windowsVirtualKeyCode, modifiers = 0) => { for (const type of ["keyDown", "keyUp"]) await workbench.call("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode, modifiers }); };
  await key("p", "KeyP", 80, platform === "darwin" ? 4 : 2);
  if (!await waitFor(() => workbench.evaluate('Boolean(document.activeElement?.closest?.(".quick-input-widget"))'), 10000)) throw new Error("Focus fixture quick open is unavailable.");
  await key("a", "KeyA", 65, platform === "darwin" ? 4 : 2);
  await workbench.call("Input.insertText", { text: join(workspace, file) });
  if (!await waitFor(() => workbench.evaluate(`Boolean([...document.querySelectorAll('.quick-input-widget .monaco-list-row')].find(row=>row.getAttribute('aria-label')?.includes(${JSON.stringify(file)})))`), 15000)) throw new Error("Focus fixture file is unavailable.");
  await mouseClick(workbench, `[...document.querySelectorAll('.quick-input-widget .monaco-list-row')].find(row=>row.getAttribute('aria-label')?.includes(${JSON.stringify(file)}))`);
  const editorInput = `[...document.querySelectorAll('.part.editor .monaco-editor')].find(editor=>editor.getAttribute('data-uri')?.endsWith('/${file}'))?.querySelector('.native-edit-context,textarea.inputarea')`;
  if (!await waitFor(() => workbench.evaluate(`Boolean(${editorInput})`), 15000)) throw new Error("Focus fixture editor is unavailable.");
  await workbench.evaluate(`${editorInput}.focus()`); await workbench.call("Input.insertText", { text: "unsaved Focus draft " });
  const visibility = `JSON.stringify(['sidebar','auxiliarybar','panel','activitybar'].map(name=>{const el=document.querySelector('.part.'+name);return Boolean(el&&el.getBoundingClientRect().width&&el.getBoundingClientRect().height)}))`;
  const original = await workbench.evaluate(visibility);
  await runCommand(workbench, "Mermaide: Toggle Agent Focus");
  let panel = await waitFor(() => connectWebview(workbench.port, "Mermaide Chat"), 30000);
  if (!panel) throw new Error("Packaged Focus chat is unavailable.");
  try {
    check(Boolean(await waitFor(() => panel.evaluate("Boolean(document.querySelector('.focus-active .focus-toolbar'))"), 15000)), "packaged native toggle enters Agent Focus around the shared chat");
    check(await workbench.evaluate(visibility) === JSON.stringify([false, false, false, false]), "packaged Focus hides surrounding workbench parts");
    check(Boolean(await workbench.evaluate('Boolean(document.querySelector(\'[aria-label="Toggle Agent Focus"]\') || document.querySelector(\'[title="Toggle Agent Focus"]\'))')), "packaged title bar exposes the Focus toggle");
    const set = async (selector, text) => panel.evaluate(`(() => { const node=document.querySelector(${JSON.stringify(selector)}); if(!node)throw new Error('Missing Focus control');const setter=Object.getOwnPropertyDescriptor(node.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set;setter.call(node,${JSON.stringify(text)});node.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    const selected = await waitFor(() => panel.evaluate('document.querySelector(".session-tab[aria-selected=true]")?.id ?? null'), 15000);
    if (!selected) throw new Error("Packaged Focus has no current session.");
    await set(".composer-input", "Retained Focus composer draft");
    const button = async text => { const clicked = await waitFor(() => panel.evaluate(`(() => {const button=[...document.querySelectorAll('button')].find(node=>node.textContent.trim()===${JSON.stringify(text)}&&!node.disabled);if(!button)return false;button.click();return true;})()`), 10000); if (!clicked) throw new Error(`Focus control unavailable: ${text}`); };
    await button("Save artifact"); await set('.artifacts form input[maxlength="200"]', "Packaged Focus report"); await set(".artifacts form textarea", "# Retained artifact\nSafe packaged report."); await button("Save to session");
    check(Boolean(await waitFor(() => panel.evaluate('document.querySelector(".artifact-preview")?.textContent?.includes("Safe packaged report.") || false'), 15000)), "packaged artifact save persists and renders its safe inline preview");
    await button("Open beside chat");
    const preview = await waitFor(() => connectWebview(workbench.port, "Packaged Focus report"), 15000);
    check(Boolean(preview), "packaged artifact opens beside the chat in a read-only native panel");
    if (preview) { check(Boolean(await waitFor(() => preview.evaluate('document.querySelector(".artifact-preview")?.textContent?.includes("Safe packaged report.") || false'), 10000)), "packaged native preview re-reads the exact session artifact"); preview.close(); }
    await runCommand(workbench, "Mermaide: Toggle Agent Focus");
    check(Boolean(await waitFor(() => workbench.evaluate(`(${visibility})===${JSON.stringify(original)}`), 15000)), "packaged classic toggle restores the previous workbench visibility");
    check(Boolean(await waitFor(() => workbench.evaluate(`Boolean([...document.querySelectorAll('.part.editor .monaco-editor')].find(editor=>editor.getAttribute('data-uri')?.endsWith('/${file}')&&editor.textContent.replace(/\u00a0/g,' ').includes('unsaved Focus draft'))) `), 10000)), "packaged Focus retains the dirty classic editor buffer");
    await runCommand(workbench, "Mermaide: Toggle Agent Focus");
    panel.close(); panel = await waitFor(() => connectWebview(workbench.port, "Mermaide Chat"), 15000); if (!panel) throw new Error("Focus did not return.");
    check(Boolean(await waitFor(() => panel.evaluate('document.querySelector(".composer-input")?.value==="Retained Focus composer draft"'), 15000)), "packaged Focus toggles retain the mounted composer draft");
    check(await panel.evaluate('document.querySelector(".session-tab[aria-selected=true]")?.id') === selected, "packaged Focus keeps the selected session");
    await button("Close preview"); await button("Packaged Focus report");
    check(Boolean(await waitFor(() => panel.evaluate('document.querySelector(".artifact-preview")?.textContent?.includes("Safe packaged report.") || false'), 10000)), "packaged session artifact reopens from its saved entry");
    check(modelCalls() === before, "packaged Focus, artifact save and native previews make zero provider calls");
    await runCommand(workbench, "Mermaide: Toggle Agent Focus");
  } finally { panel?.close(); }
}
