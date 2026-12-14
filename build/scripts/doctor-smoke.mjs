import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";
import { createClient, DoctorReport, SupportPreview } from "@mermaide/protocol";
import { readRunFile, runFilePath, workspaceHash } from "../../core/packages/cli/src/runfile.ts";
import { requestAttachCredentials } from "../../core/packages/cli/src/attach-broker.ts";

/** Native Doctor and reviewed export on the existing disposable packaged Core. */
export async function verifyDoctor({ workbench, workspace, dataDir, artifacts, check, waitFor, runCommand, mouseClick, modelCalls }) {
  const before = modelCalls(), stamp = Date.now(), destination = join(artifacts, `doctor-support-${stamp}.zip`), marker = join(artifacts, `doctor-ready-${stamp}.zip`), privateFile = join(workspace, "review", `doctor-private-${stamp}.txt`);
  writeFileSync(marker, "", { flag: "wx", mode: 0o600 }); writeFileSync(privateFile, "doctor-file-content-canary", { flag: "wx", mode: 0o600 });
  const run = readRunFile(runFilePath(dataDir, workspaceHash(workspace))); if (!run) throw new Error("No packaged owning Core.");
  const attachment = await requestAttachCredentials({ dataDir, run }), client = createClient({ baseUrl: `http://127.0.0.1:${attachment.run.port}`, token: attachment.token });
  const enter = async () => { for (const type of ["keyDown", "keyUp"]) await workbench.call("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }); };
  const choose = async label => {
    const focused = await waitFor(async () => workbench.evaluate('Boolean(document.activeElement?.matches(".quick-input-widget input")&&document.activeElement.offsetParent!==null)'), 15000); if (!focused) return false;
    await workbench.evaluate('document.activeElement.select()'); await workbench.call("Input.insertText", { text: label });
    const expression = `(() => {const root=document.querySelector('.quick-input-widget');if(!root?.offsetParent)return null;return [...root.querySelectorAll('.monaco-list-row')].find(row=>{const value=row.getAttribute('aria-label')??'';return value===${JSON.stringify(label)}||value.startsWith(${JSON.stringify(label + ",")});})??null;})()`;
    if (!await waitFor(async () => workbench.evaluate(`Boolean(${expression})`), 15000)) return false;
    return mouseClick(workbench, expression);
  };
  try {
    const response = await client.call("getDoctor", {}); if (!response.ok) throw new Error("Packaged Doctor API is unavailable."); const report = DoctorReport.parse(response.value);
    check(report.checks.some(item => item.category === "provider" && item.status === "pass") && report.checks.some(item => item.category === "graph" && item.code === "unavailable"), "packaged Doctor checks metadata and reports the absent graph truthfully");
    await runCommand(workbench, "Mermaide: Open Doctor");
    const visible = await waitFor(async () => workbench.evaluate('[...document.querySelectorAll("[role=treeitem]")].some(row=>(row.getAttribute("aria-label")??"").includes("mermaide-graph health")&&(row.getAttribute("aria-label")??"").includes("Suggested fix"))'), 20000);
    check(Boolean(visible), "packaged native Doctor shows status and suggested fixes"); if (!visible) return;
    const prepared = await client.call("prepareSupport", { body: {} }); if (!prepared.ok) throw new Error("Packaged support preview is unavailable."); const preview = SupportPreview.parse(prepared.value);
    check(!JSON.stringify(preview).includes("doctor-file-content-canary") && !JSON.stringify(preview).includes("sk-fake"), "packaged support preview excludes credentials and project file contents");
    await runCommand(workbench, "Mermaide: Export Support Bundle");
    for (const file of preview.files) {
      const picked = await choose(file.name); check(Boolean(picked), "packaged support review opens " + file.name); if (!picked) return;
      const readOnly = await waitFor(async () => workbench.evaluate('[...document.querySelectorAll(".part.editor .monaco-editor[data-uri]")].some(editor=>(editor.getAttribute("data-uri")??"").startsWith("mermaide-doctor-support:")&&(editor.querySelector(".native-edit-context")?.getAttribute("aria-autocomplete")==="none"||editor.querySelector("textarea.inputarea")?.getAttribute("aria-readonly")==="true"))'), 15000);
      check(Boolean(readOnly), "packaged support file is a read-only native document"); if (!readOnly) return;
      const button = `([...document.querySelectorAll('.notifications-toasts .monaco-button,.notification-list-item-buttons-container .monaco-button')].find(node=>node.offsetParent!==null&&node.textContent.trim()==='Continue review')??null)`;
      if (!await waitFor(async () => workbench.evaluate(`Boolean(${button})`), 15000) || !await mouseClick(workbench, button)) throw new Error("Review continuation is unavailable.");
    }
    check(await choose("Save reviewed ZIP…"), "packaged support export requires explicit Save after every file review");
    const ready = await waitFor(async () => workbench.evaluate('(()=>{const root=document.querySelector(".quick-input-widget"),input=root?.querySelector(".quick-input-box input");return Boolean(input?.offsetParent&&input.placeholder==="Folder path"&&root.querySelector(".quick-input-list .monaco-list-row")&&root.querySelector(".quick-input-progress")?.getAttribute("aria-hidden")==="true");})()'), 20000); if (!ready) throw new Error("Support save dialog is not ready.");
    await workbench.evaluate('(()=>{const input=document.querySelector(".quick-input-widget .quick-input-box input");input.focus();input.select();})()');
    await workbench.call("Input.insertText", { text: destination });
    const folder = await waitFor(async () => workbench.evaluate('(()=>{const root=document.querySelector(".quick-input-widget");return root?.offsetParent!==null&&root.querySelector("input")?.value===' + JSON.stringify(destination) + '&&[...root.querySelectorAll(".quick-input-list .monaco-list-row")].some(row=>row.textContent.includes(' + JSON.stringify(basename(marker)) + '));})()'),15000); if (!folder) throw new Error("Support destination did not settle.");
    await enter(); const saved = await waitFor(async () => existsSync(destination), 15000); check(Boolean(saved), "packaged support export saves only after the native save dialog"); if (!saved) return;
    const opened = spawnSync("python3", ["-c", "import zipfile,json,sys;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print(json.dumps({n:z.read(n).decode() for n in z.namelist()}))", destination], { encoding: "utf8", maxBuffer: 2 * 1024 * 1024 });
    const files = opened.status === 0 ? JSON.parse(opened.stdout) : {};
    check(opened.status === 0 && files["doctor.json"] && files["config.json"] && Object.keys(files).every(name => /^(?:doctor|config)\.json$|^logs\/\d{4}-\d{2}-\d{2}\.json$/.test(name)) && !JSON.stringify(files).includes("doctor-file-content-canary") && !JSON.stringify(files).includes("sk-fake"), "packaged support ZIP is interoperable and excludes raw secrets and project contents");
    check(modelCalls() === before, "packaged Doctor checks, file review and support export make zero model calls");
  } finally { rmSync(marker, { force: true }); rmSync(destination, { force: true }); rmSync(privateFile, { force: true }); }
}
