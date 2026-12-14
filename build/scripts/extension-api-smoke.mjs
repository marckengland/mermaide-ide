import { build } from 'esbuild';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
/** Disposable client extension: exercises the exported API in the shipped VS Code host. */
export async function prepareExtensionApiProbe(extensionsDir,artifacts){
  const folder=join(extensionsDir,'fixture.extension-api-compat-1.0.0'),report=join(artifacts,'extension-api-compat.json');mkdirSync(folder,{recursive:true});
  writeFileSync(join(folder,'package.json'),JSON.stringify({name:'extension-api-compat',publisher:'fixture',version:'1.0.0',engines:{vscode:'^1.134.0'},main:'./main.cjs',extensionDependencies:['mermaide.mermaide'],activationEvents:['onCommand:fixture.api.start'],contributes:{commands:[{command:'fixture.api.start',title:'Run SDK Compatibility Probe'},{command:'fixture.api.stop',title:'Stop SDK Compatibility Probe'}]}}));
  const source=`import * as vscode from 'vscode';import{writeFileSync}from'node:fs';import{requireApi}from'@mermaide/extension-api';
export function activate(context){let registrations=[],state={events:0};const save=()=>writeFileSync(${JSON.stringify(report)},JSON.stringify(state));
context.subscriptions.push(vscode.commands.registerCommand('fixture.api.start',async()=>{try{const extension=vscode.extensions.getExtension('mermaide.mermaide');if(!extension)throw Error('Built-in extension absent');const api=requireApi(await extension.activate());
registrations.push(api.registerChatReference('fixture.notes',{label:'SDK notes',resolve:async()=>({label:'SDK notes',text:'SDK reference',paths:[]})}),api.registerSlashCommand('fixture.hello',{description:'SDK greeting',run:async()=>{state.command=true;return'SDK command reply';}}),api.registerBoardSource('fixture.tasks',{label:'SDK source',items:async()=>[{id:'one',title:'SDK external task',status:'queued'}]}),api.registerView('fixture.status',{title:'SDK view',render:async()=>{state.view=true;return'SDK view content';}}),api.onSessionEvent(()=>{state.events++;save();}));
const sessions=await api.sessions.list(),specs=await api.specs.list(),usage=await api.usage.read();await vscode.commands.executeCommand('mermaide.api.command.fixture.hello');await vscode.commands.executeCommand('mermaide.api.view.fixture.status');state={...state,viewText:vscode.window.activeTextEditor?.document.getText()==='SDK view content',readOnly:vscode.window.activeTextEditor?.document.uri.scheme==='mermaide-extension'&&!vscode.window.activeTextEditor?.document.isDirty,version:api.version,major:api.extensionApi,reads:Array.isArray(sessions)&&Array.isArray(specs)&&typeof usage.incomplete==='boolean',commands:(await vscode.commands.getCommands(true)).filter(id=>id.startsWith('mermaide.api.')&&id.includes('fixture.')).length};await vscode.commands.executeCommand('workbench.action.closeActiveEditor');save();}catch(error){state.error=String(error);save();}}),vscode.commands.registerCommand('fixture.api.stop',async()=>{for(const registration of registrations)registration.dispose();registrations=[];state.disposed=!(await vscode.commands.getCommands(true)).some(id=>id.startsWith('mermaide.api.')&&id.includes('fixture.'));save();}));context.subscriptions.push({dispose(){for(const registration of registrations)registration.dispose();}});}`;
  await build({stdin:{contents:source,resolveDir:resolve('.'),sourcefile:'extension-api-probe.ts',loader:'ts'},bundle:true,platform:'node',format:'cjs',target:'node24',external:['vscode'],outfile:join(folder,'main.cjs'),logLevel:'silent'});
  return report;
}
export async function verifyExtensionApi({workbench,report,check,waitFor,runCommand,connectWebview,modelCalls}){
  const before=modelCalls();await runCommand(workbench,'Run SDK Compatibility Probe');
  const ready=await waitFor(async()=>existsSync(report)&&Boolean(JSON.parse(readFileSync(report,'utf8')).reads||JSON.parse(readFileSync(report,'utf8')).error),15000);
  const evidence=ready?JSON.parse(readFileSync(report,'utf8')):{};
  check(ready&&!evidence.error&&evidence.version==='1.0.0'&&evidence.major==='1'&&evidence.reads,'shipped IDE exports the versioned API and supplies sessions, specs and truthful usage to a real client extension');
  check(evidence.commands===4&&evidence.command&&evidence.view&&evidence.viewText&&evidence.readOnly,'client extension registers references, commands, board sources and views and executes real host callbacks');
  await runCommand(workbench,'Mermaide: Open Task Board');
  const panel=await waitFor(()=>connectWebview(workbench.port,'Mermaide Task Board'),15000);
  try{check(!!panel&&await waitFor(()=>panel.evaluate(`(()=>{const card=[...document.querySelectorAll('.board-card')].find(node=>node.textContent.includes('SDK external task'));return Boolean(card&&card.textContent.includes('SDK source')&&card.querySelectorAll('button').length===0);})()`),15000),'registered board source appears in the actual task board without native action buttons');}finally{panel?.close();}
  await runCommand(workbench,'Stop SDK Compatibility Probe');
  check(await waitFor(async()=>JSON.parse(readFileSync(report,'utf8')).disposed===true,5000)&&modelCalls()===before,'client disposables revoke all registrations without a provider request');
}
