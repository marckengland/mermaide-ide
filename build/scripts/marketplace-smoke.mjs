import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
/** A metadata-only extension in the disposable profile: no executable or activation event. */
export function prepareMarketplaceFixture(extensionsDir, artifacts) {
 const directory = join(extensionsDir, "fixture.marketplace-sample-1.0.0"); mkdirSync(directory, { recursive: true });
 writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "marketplace-sample", publisher: "fixture", displayName: "Marketplace lifecycle fixture", version: "1.0.0", engines: { vscode: "^1.134.0" }, description: "Disposable Marketplace lifecycle fixture.", license: "MIT" }));
 const probe = join(extensionsDir, "fixture.marketplace-probe-1.0.0"), report = join(artifacts, "marketplace-native-theme.json"); mkdirSync(probe, { recursive: true });
 writeFileSync(join(probe, "package.json"), JSON.stringify({ name: "marketplace-probe", publisher: "fixture", version: "1.0.0", engines: { vscode: "^1.134.0" }, main: "./main.cjs", activationEvents: ["onCommand:fixture.marketplace.theme"], contributes: { commands: [{ command: "fixture.marketplace.theme", title: "Register Marketplace Theme Probe" }, { command: "fixture.marketplace.withdraw", title: "Withdraw Marketplace Theme Probe" }] } }));
 writeFileSync(join(probe, "main.cjs"), `const vscode=require('vscode'),{writeFileSync}=require('node:fs');exports.activate=context=>{const run=async themes=>{try{const result=await vscode.commands.executeCommand('mermaide.marketplace.editor',{operation:'syncThemes',scope:'f'.repeat(32),themes});writeFileSync(${JSON.stringify(report)},JSON.stringify(result));}catch(error){writeFileSync(${JSON.stringify(report)},JSON.stringify({error:String(error)}));}};context.subscriptions.push(vscode.commands.registerCommand('fixture.marketplace.theme',()=>run([{id:'package:fixture/theme',name:'Marketplace Verified Night',json:JSON.stringify({type:'dark',colors:{'editor.background':'#112233'}})}])),vscode.commands.registerCommand('fixture.marketplace.withdraw',()=>run([])));};`);
 return report;
}
/** Drive the production view, Core relay and pinned native command; no model request is needed. */
export async function verifyMarketplace({ workbench, check, waitFor, runCommand, connectWebview, modelCalls, report }) {
 const before = modelCalls(); let view;
 try {
  await runCommand(workbench, "Register Marketplace Theme Probe");
  check(await waitFor(async () => existsSync(report) && Boolean(JSON.parse(readFileSync(report, "utf8")).registered === 1 || JSON.parse(readFileSync(report, "utf8")).error), 15000), "packaged native theme probe completes");
  const theme = JSON.parse(readFileSync(report, "utf8"));
  check(theme.registered === 1 && !theme.error, "packaged native manager installs one metadata-only theme as a workspace contribution" + (theme.error ? ": " + theme.error : ""));
  await runCommand(workbench, "Withdraw Marketplace Theme Probe");
  check(await waitFor(async () => existsSync(report) && JSON.parse(readFileSync(report, "utf8")).registered === 0, 15000), "packaged native manager withdraws the workspace theme registration");
  await runCommand(workbench, "Mermaide: Open Marketplace");
  view = await waitFor(() => connectWebview(workbench.port, "Mermaide Marketplace"), 30000);
  check(Boolean(view), "packaged Marketplace webview connects through the active workbench port");
  if (!view) { throw new Error("Packaged Marketplace webview did not connect"); }
  check(await waitFor(() => view.evaluate("Boolean(document.querySelector('h1')?.textContent==='Marketplace')"), 15000), "packaged Marketplace opens its production bundle");
  await view.evaluate("(() => {const select=document.querySelector('select');select.value='installed';select.dispatchEvent(new Event('change',{bubbles:true}));})()");
  const row = "[...document.querySelectorAll('.marketplace-result')].find(button=>button.getAttribute('aria-label')==='fixture/marketplace-sample · Editor extension')";
  check(await waitFor(() => view.evaluate(`Boolean(${row})`), 30000), "packaged merged inventory contains the actual disposable native extension");
  await view.evaluate(`(${row})?.click()`);
  const action = label => `[...document.querySelectorAll('.marketplace-actions button')].find(button=>button.textContent.trim()===${JSON.stringify(label)})`;
  const review = async label => {
   check(await waitFor(() => view.evaluate(`Boolean((${action(label)})&&!(${action(label)}).disabled)`), 30000), `packaged Marketplace exposes ${label} for the actual installed state`);
   await view.evaluate(`(${action(label)}).click()`);
   check(await waitFor(() => view.evaluate("Boolean(document.querySelector('.marketplace-review'))"), 15000), `packaged ${label} waits for an exact authority review`);
   const disclosure = await view.evaluate("document.querySelector('.marketplace-review').textContent");
   check(disclosure.includes("editor:fixture.marketplace-sample") && disclosure.includes("1.0.0") && disclosure.includes("native editor authority"), `packaged ${label} discloses the exact version and native authority`);
  };
  const confirm = async () => {
   await view.evaluate("(() => {document.querySelector('.marketplace-review input[type=checkbox]').click();})()");
   check(await waitFor(() => view.evaluate("Boolean([...document.querySelectorAll('.marketplace-review button')].find(button=>button.textContent==='Confirm change'&&!button.disabled))"), 10000), "packaged native confirmation requires checked review consent");
   await view.evaluate("[...document.querySelectorAll('.marketplace-review button')].find(button=>button.textContent==='Confirm change').click()");
   check(await waitFor(() => view.evaluate("!document.querySelector('.marketplace-review')&&!document.querySelector('form button')?.disabled"), 30000), "packaged native operation completes before reporting its result");
  };
  await review("Disable"); await view.evaluate("[...document.querySelectorAll('.marketplace-review button')].find(button=>button.textContent==='Cancel review').click()");
  check(await view.evaluate(`Boolean(${action("Disable")})`), "declining native review leaves the extension enabled");
  await review("Disable"); await confirm();
  check(await waitFor(() => view.evaluate(`Boolean(${action("Enable")})`), 30000), "packaged disable reflects actual native enablement");
  await review("Enable"); await confirm();
  check(await waitFor(() => view.evaluate(`Boolean(${action("Disable")})`), 30000), "packaged enable restores the reviewed installed version");
  await review("Remove"); await confirm();
  check(await waitFor(() => view.evaluate(`!(${row})`), 30000), "packaged removal withdraws the actual native extension from the merged inventory");
  check(modelCalls() === before, "Marketplace search and native lifecycle use zero model calls");
 } finally { await view?.close(); await runCommand(workbench, "View: Close Editor"); }
}
