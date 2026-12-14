import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

/** Only verify-build's temporary roots are touched. */
export async function verifyStorage({ workbench, check, waitFor, runCommand, connectWebview, dataDir, corePid, artifacts, modelCalls }) {
  const before = modelCalls(), graph = join(dataDir, "graph", "storage-smoke.bin"), value = "isolated storage fixture".repeat(50000), archive = join(artifacts, "storage-smoke-" + Date.now() + ".mermaide-backup");
  const marker = join(artifacts, "storage-dialog-ready-" + Date.now() + ".mermaide-backup"); writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
  mkdirSync(join(dataDir, "graph"), { recursive: true }); writeFileSync(graph, value);
  const enter = async () => {
    await workbench.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await workbench.call("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  };
  const nativeButton = async label => {
    const ready = await waitFor(async () => workbench.evaluate("(() => { const button=[...document.querySelectorAll('.notifications-toasts .monaco-button,.notification-list-item-buttons-container .monaco-button,.monaco-dialog-box .monaco-button,.dialog-box .monaco-button')].find(node=>node.offsetParent!==null&&node.textContent.trim()===" + JSON.stringify(label) + ");if(!button)return false;button.click();return true;})()"), 30000);
    check(Boolean(ready), "native Storage offers " + label); return Boolean(ready);
  };
  const choose = async label => {
    const ready = await waitFor(async () => workbench.evaluate("(() => { const root=document.querySelector('.quick-input-widget');if(!root||root.offsetParent===null)return false;const row=[...root.querySelectorAll('.monaco-list-row')].find(node=>node.textContent.includes(" + JSON.stringify(label) + "));if(!row)return false;row.click();return true;})()"), 15000);
    if (ready) await enter(); return Boolean(ready);
  };
  const fileDialog = async () => {
    const ready = await waitFor(async () => workbench.evaluate('(() => {const root=document.querySelector(".quick-input-widget"),input=root?.querySelector(".quick-input-box input");return Boolean(input?.offsetParent&&input.placeholder==="Folder path"&&root.querySelector(".quick-input-list .monaco-list-row")&&root.querySelector(".quick-input-progress")?.getAttribute("aria-hidden")==="true");})()'), 20000); if (!ready) return false;
    await workbench.evaluate('(() => {const input=document.querySelector(".quick-input-widget .quick-input-box input");input.focus();input.select();})()');
    await workbench.call("Input.insertText", { text: archive });
    const directoryReady = await waitFor(async () => workbench.evaluate('(() => {const root=document.querySelector(".quick-input-widget");return root?.offsetParent!==null&&root.querySelector("input")?.value===' + JSON.stringify(archive) + '&&[...root.querySelectorAll(".quick-input-list .monaco-list-row")].some(node=>node.textContent.includes(' + JSON.stringify(basename(marker)) + '));})()'),15000);
    if (!directoryReady) return false;
    await workbench.evaluate('document.querySelector(".quick-input-widget .quick-input-box input")?.focus()'); await enter();
    return Boolean(await waitFor(async () => workbench.evaluate('!document.querySelector(".quick-input-widget")?.offsetParent||document.querySelector(".quick-input-widget input")?.placeholder!=="Folder path"'),15000));
  };
  await runCommand(workbench, "Mermaide: Open Storage"); let panel = await waitFor(async () => connectWebview(workbench.port, "Mermaide Storage"), 30000);
  check(Boolean(panel), "the packaged Storage command opens its panel"); if (!panel) return;
  const reopen = async () => { panel.close(); await runCommand(workbench, "Mermaide: Open Storage"); panel = await waitFor(async () => connectWebview(workbench.port, "Mermaide Storage"), 30000); check(Boolean(panel), "packaged Storage returns after the native review"); return Boolean(panel); };
  try {
    check(Boolean(await waitFor(async () => panel.evaluate('document.querySelectorAll("tbody tr").length===7'), 15000)), "packaged Storage shows all seven categories");
    const button = async label => {
      const clicked = await waitFor(async () => panel.evaluate('(() => {const button=[...document.querySelectorAll("button")].find(node=>node.textContent.trim()===' + JSON.stringify(label) + ');if(!button||button.disabled)return false;button.click();return true;})()'),30000);
      check(Boolean(clicked), "packaged Storage is ready for " + label); return Boolean(clicked);
    };
    let pid = corePid(dataDir);
    if (!await button("Clean code graph")) return; check(await choose("Clean all unprotected records"), "packaged Storage chooses category cleanup scope");
    if (!await nativeButton("Clean and keep recovery copy")) return;
    check(Boolean(await waitFor(async () => !existsSync(graph) && corePid(dataDir) && corePid(dataDir)!==pid, 30000)), "packaged cleanup deletes only the reviewed fixture and restarts Core");
    if (!await nativeButton("Undo data operation")) return;
    check(Boolean(await waitFor(async () => existsSync(graph) && readFileSync(graph,"utf8")===value, 30000)), "packaged cleanup undo restores the exact retained bytes");
    if (!await reopen()) return;
    await waitFor(async () => panel.evaluate('document.querySelector("main")?.getAttribute("aria-busy")==="false"'), 15000);
    if (!await button("Export backup")) return; check(await fileDialog(), "packaged export chooses a native archive path");
    const exported = Boolean(await waitFor(async () => existsSync(archive), 30000));
    check(exported, "packaged export writes one portable archive");
    if (!exported) { const diagnostic = await workbench.evaluate('JSON.stringify({quick:[...document.querySelectorAll(".quick-input-widget")].map(node=>({visible:node.offsetParent!==null,value:node.querySelector("input")?.value,placeholder:node.querySelector("input")?.placeholder,rows:[...node.querySelectorAll(".monaco-list-row")].slice(0,10).map(row=>row.getAttribute("aria-label"))})),notifications:[...document.querySelectorAll(".notification-list-item")].map(node=>node.textContent)})'); console.log("Storage export dialog diagnostic: " + diagnostic); return; }
    await waitFor(async () => panel.evaluate('document.querySelector("main")?.getAttribute("aria-busy")==="false"'), 15000);
    writeFileSync(graph, "after backup"); pid = corePid(dataDir);
    if (!await button("Import backup")) return; check(await fileDialog(), "packaged import selects the exported archive");
    check(await choose("Keep stored workspace namespaces"), "packaged import keeps namespaces unless explicitly remapped");
    if (!await nativeButton("Import reviewed backup")) return;
    check(Boolean(await waitFor(async () => existsSync(graph) && readFileSync(graph,"utf8")===value && !corePid(dataDir), 30000)), "packaged import holds Core offline while verified data can still be undone");
    if (!await nativeButton("Undo import")) return;
    check(Boolean(await waitFor(async () => readFileSync(graph,"utf8")==="after backup" && corePid(dataDir) && corePid(dataDir)!==pid, 30000)), "packaged import undo restores the previous data");
    if (!await reopen()) return; pid = corePid(dataDir);
    if (!await button("Import backup")) return; check(await fileDialog(), "packaged committed import selects the same exported archive");
    check(await choose("Keep stored workspace namespaces"), "packaged committed import preserves the reviewed namespaces");
    if (!await nativeButton("Import reviewed backup") || !await nativeButton("Keep imported data")) return;
    check(Boolean(await waitFor(async () => existsSync(graph) && readFileSync(graph,"utf8")===value && corePid(dataDir) && corePid(dataDir)!==pid, 30000)), "packaged import restores verified data and restarts Core");
    check(modelCalls() === before, "packaged Storage maintenance makes zero provider requests");
  } finally { panel?.close(); rmSync(marker, { force: true }); }
}
