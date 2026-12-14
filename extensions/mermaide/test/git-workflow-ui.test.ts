import { afterEach,expect,it,vi } from 'vitest';
import type { CoreCall } from '../src/chat/store.ts';
const ui=vi.hoisted(()=>({commands:new Map<string,(arg?:unknown)=>Promise<void>>(),picks:[] as number[],inputs:[] as string[],providers:new Map<string,{provideTextDocumentContent(uri:{toString():string}):string}>(),documents:[] as string[],confirm:vi.fn(),notice:vi.fn(),error:vi.fn()}));
vi.mock('vscode',()=>({commands:{registerCommand:(name:string,run:(arg?:unknown)=>Promise<void>)=>{ui.commands.set(name,run);return{dispose:()=>ui.commands.delete(name)};}},Disposable:{from:(...all:{dispose():void}[])=>({dispose:()=>all.forEach(x=>x.dispose())})},Uri:{parse:(value:string)=>({scheme:value.split(':')[0],toString:()=>value})},l10n:{t:(text:string,...values:unknown[])=>text.replace(/\{(\d+)\}/g,(_,n:string)=>String(values[Number(n)]))},window:{showQuickPick:async(items:unknown[])=>{const index=ui.picks.shift();return index===undefined?undefined:items[index];},showInputBox:async()=>ui.inputs.shift(),showWarningMessage:ui.confirm,showInformationMessage:ui.notice,showErrorMessage:ui.error,showTextDocument:async()=>{}},workspace:{registerTextDocumentContentProvider:(scheme:string,provider:{provideTextDocumentContent(uri:{toString():string}):string})=>{ui.providers.set(scheme,provider);return{dispose:()=>ui.providers.delete(scheme)};},openTextDocument:async(uri:{scheme:string;toString():string})=>{const text=ui.providers.get(uri.scheme)!.provideTextDocumentContent(uri);ui.documents.push(text);return{getText:()=>text};}}}));
import { registerGitWorkflow } from '../src/specs/git-ui.ts';
afterEach(()=>{ui.commands.clear();ui.providers.clear();ui.picks.length=0;ui.inputs.length=0;ui.documents.length=0;vi.clearAllMocks();});
const target={spec:{id:'demo',root:'.mermaide/specs'}},plan={id:'10d26de6-c75b-42f3-a9a4-e0fd02877140',approvalHash:'a'.repeat(64),action:'push',description:'Push feature at exact commit; never default branch.',expiresAt:'2026-11-06T00:00:00.000Z'};
it('opens the full read-only plan and applies its exact approval only after explicit confirmation',async()=>{
 const calls:{route:string;request:unknown}[]=[];const call:CoreCall=async(route,request)=>{calls.push({route,request});return{ok:true,value:route==='createSession'?{id:'ses_00000000000000000000000000'}:route==='planGitWorkflow'?plan:{message:'Finished'}};};
 const registered=registerGitWorkflow(call);ui.picks.push(3);ui.confirm.mockResolvedValueOnce('Apply Reviewed Action');await ui.commands.get('mermaide.specs.gitWorkflow')!(target);
 expect(ui.documents).toEqual([plan.description]);expect(calls.find(x=>x.route==='applyGitWorkflow')).toEqual({route:'applyGitWorkflow',request:{body:{id:plan.id,approvalHash:plan.approvalHash,reviewed:true}}});registered.dispose();
});
it('keeps cancellation read-only after presenting the plan',async()=>{
 const calls:string[]=[];const call:CoreCall=async route=>{calls.push(route);return{ok:true,value:route==='createSession'?{id:'ses_00000000000000000000000000'}:plan};};
 const registered=registerGitWorkflow(call);ui.picks.push(3);ui.confirm.mockResolvedValueOnce(undefined);await ui.commands.get('mermaide.specs.gitWorkflow')!(target);expect(calls).not.toContain('applyGitWorkflow');expect(ui.documents).toHaveLength(1);registered.dispose();
});

it('stores a hosting credential through the existing secret route without making a Git plan',async()=>{
 const calls:{route:string;request:unknown}[]=[];const call:CoreCall=async(route,request)=>{calls.push({route,request});return{ok:true,value:{name:'env:GH_TOKEN'}};};
 const registered=registerGitWorkflow(call);ui.picks.push(6,0);ui.inputs.push('fixture-private-canary');await ui.commands.get('mermaide.specs.gitWorkflow')!(target);
 expect(calls).toEqual([{route:'putSecret',request:{params:{name:'env:GH_TOKEN'},body:{value:'fixture-private-canary'}}}]);expect(ui.documents).toHaveLength(0);registered.dispose();
});
