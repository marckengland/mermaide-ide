import { readFileSync } from "node:fs";
import { join } from "node:path";
/** Native audit inspection uses the read-only document provider and no model request. */
export async function verifyAudit({workbench,dataDir,check,waitFor,runCommand,modelCalls}){
 const calls=modelCalls(),path=join(dataDir,"audit","actions.jsonl"),before=readFileSync(path);
 await runCommand(workbench,"Mermaide: Inspect Action Audit Log");
 const visible=await waitFor(async()=>workbench.evaluate(`Boolean([...document.querySelectorAll('.part.editor .monaco-editor[data-uri]')].find(editor=>(editor.getAttribute('data-uri')??'').includes('mermaide-doctor-support:/audit/actions.json')&&editor.textContent.includes('healthy')&&editor.textContent.includes('integrity')))`),15000);
 check(Boolean(visible),"packaged audit inspection opens the healthy full-chain snapshot");
 const readonly=await waitFor(async()=>workbench.evaluate(`Boolean([...document.querySelectorAll('.part.editor .monaco-editor[data-uri]')].find(editor=>(editor.getAttribute('data-uri')??'').includes('mermaide-doctor-support:/audit/actions.json')&&(editor.querySelector('.native-edit-context')?.getAttribute('aria-autocomplete')==='none'||editor.querySelector('textarea.inputarea')?.getAttribute('aria-readonly')==='true')))`),15000);
 check(Boolean(readonly),"packaged audit snapshot is read-only");check(readFileSync(path).equals(before),"packaged audit inspection never appends or repairs evidence");check(modelCalls()===calls,"packaged audit inspection makes zero model calls");
}
