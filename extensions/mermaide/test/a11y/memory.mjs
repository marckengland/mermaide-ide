import {expect} from "@playwright/test";
/** Production Memory panel, host grants and theme tokens; never calls a real provider. */
export async function verifyMemory({browser,themes,check,axe,openMemory}){
 for(const theme of Object.keys(themes)){
  const context=await browser.newContext({viewport:{width:1000,height:1100}});
  try{
   const entries=[],settings={enabled:false,byteBudget:8192,topK:20};let modelCalls=0,outcome=null;const sourceId="ses_"+"0".repeat(25)+"1",turnId="trn_"+"0".repeat(25)+"1";
   const answer=(route,request)=>{
    if(route==="listMemory")return {ok:true,value:{entries,settings,problems:[]}};
    if(route==="listSessions")return {ok:true,value:{sessions:[{id:sourceId,title:"Correction source",titleSource:"user",type:"vibe",mode:"autopilot",status:"idle",pinned:false,model:null,effort:null,agent:"build",revert:null,parent:null,createdAt:"2026-11-06T00:00:00.000Z",updatedAt:"2026-11-06T00:00:00.000Z"}]}};
    if(route==="getMemorySource")return {ok:true,value:{sessionId:sourceId,turnId,state:"completed",outcome}};
    if(route==="recordMemoryOutcome"){const {expectedRevision,...fields}=request.body;outcome={...fields,revision:expectedRevision+1,sourceDigest:"a".repeat(64),at:"2026-11-06T00:00:00.000Z"};return {ok:true,value:outcome};}
    if(route==="putMemorySettings"){Object.assign(settings,request.body);return {ok:true,value:{...settings}};}
    if(route==="proposeMemory"){const row={id:"mem_"+"a".repeat(32),revision:1,digest:"a".repeat(64),status:"proposed",draft:request.body,repo:"fixture",updated:"2026-11-06T00:00:00.000Z",file:null};entries.push(row);return {ok:true,value:row};}
    const row=entries.find(entry=>entry.id===request.params?.id);
    if(route==="reviewMemory"){row.status=request.body.decision==="approve"?"approved":"rejected";row.revision++;return {ok:true,value:{...row}};}
    if(route==="editMemory"){row.draft=request.body.draft;row.status="proposed";row.revision++;return {ok:true,value:{...row}};}
    if(route==="removeMemory"){entries.splice(0);return {ok:true,value:{removed:true}};}
    if(route==="draftMemory"){modelCalls++;const row={id:"mem_"+"b".repeat(32),revision:1,digest:"b".repeat(64),status:"proposed",applications:0,draft:{scope:"repo",kind:"lesson",content:"Inspect errors before retrying.",evidence:["User correction."],strength:0.9,lesson:{trigger:"correction",applicability:"When the TypeScript compiler fails.",action:"Read the actual compiler error.",verificationMethod:"User correction.",supersedes:[],source:{sessionId:sourceId,turnId,digest:"a".repeat(64),outcomeRevision:0,failureTurnId:null}}},repo:"workspace",updated:"2026-11-06T00:00:00.000Z",file:null};entries.push(row);return {ok:true,value:row};}
   };
   const host=await openMemory(context,theme,answer),page=host.page;
   await page.getByRole("button",{name:"New proposal",exact:true}).waitFor();await page.getByRole("button",{name:"New proposal",exact:true}).click();
   await page.getByLabel("Memory text",{exact:true}).fill("Prefer TypeScript for this project.");await page.getByLabel("Evidence",{exact:true}).fill("Explicit user preference.");await page.getByRole("button",{name:"Save proposal",exact:true}).focus();await page.keyboard.press("Enter");await page.getByRole("button",{name:"Approve memory",exact:true}).waitFor();
   check(entries.length===1&&entries[0].status==="proposed",`memory (${theme}) keeps saved proposals inactive`);
   const approve=page.getByRole("button",{name:"Approve memory",exact:true});await expect(approve).toBeEnabled();await approve.focus();await expect(approve).toBeFocused();await page.keyboard.press("Enter");await page.getByText("Memory approved.",{exact:true}).waitFor();check(entries[0].status==="approved",`memory (${theme}) requires explicit keyboard approval`);
   const desktop=await axe(page);check(desktop.length===0,`memory (${theme}, 1000px) has no axe violations`,JSON.stringify(desktop));await page.setViewportSize({width:360,height:900});const narrow=await axe(page);check(narrow.length===0,`memory (${theme}, 360px) has no axe violations`,JSON.stringify(narrow));
   check(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`memory (${theme}) fits a narrow viewport`);
   await page.getByRole("button",{name:"Delete memory",exact:true}).click();await page.getByText("Memory deleted.",{exact:true}).waitFor();check(entries.length===0&&modelCalls===0,`memory (${theme}) removes entries without a model call`);check(host.problems.length===0,`memory (${theme}) has no production browser or CSP errors`,host.problems.join("\n"));
   await page.getByLabel("Enable memory for this repository",{exact:true}).check();await page.getByRole("button",{name:"Save memory settings",exact:true}).click();await page.getByText("Memory settings saved.",{exact:true}).waitFor();check(!await page.getByLabel("Propose lessons automatically",{exact:true}).isChecked(),`lessons (${theme}) leave background model work off by default`);
   await page.getByLabel("Kind",{exact:true}).selectOption("lesson");await page.getByLabel("Source session",{exact:true}).selectOption(sourceId);await page.getByText("Outcome: unknown",{exact:true}).waitFor();await page.getByLabel("Draft instruction",{exact:true}).fill("Remember this correction.");await page.getByRole("button",{name:"Create model draft",exact:true}).click();await page.getByText("Model draft saved; review it before approval.",{exact:true}).waitFor();check(entries[0]?.status==="proposed"&&entries[0].draft.lesson.action.includes("compiler"),`lessons (${theme}) show structured inactive proposals`);
   await expect(approve).toBeEnabled();await approve.focus();await expect(approve).toBeFocused();await page.keyboard.press("Enter");await page.getByText("Memory approved.",{exact:true}).waitFor();await page.getByLabel("Outcome verification method",{exact:true}).fill("Reran the compiler successfully.");await page.getByLabel("Outcome evidence",{exact:true}).fill("Compiler exit zero.");const record=page.getByRole("button",{name:"Record outcome",exact:true});await expect(record).toBeEnabled();await record.focus();await page.keyboard.press("Enter");await page.getByText("Outcome: accepted",{exact:true}).waitFor();check(outcome?.outcome==="accepted"&&modelCalls===1,`lessons (${theme}) record explicit keyboard acceptance without another model call`);
   for(const width of [1000,360]){await page.setViewportSize({width,height:1100});const violations=await axe(page);check(violations.length===0,`lessons (${theme}, ${width}px) have no axe violations`,JSON.stringify(violations));check(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`lessons (${theme}, ${width}px) fit the viewport`);}check(host.problems.length===0,`lessons (${theme}) have no browser or CSP errors`,host.problems.join("\n"));
  }finally{await context.close();}
 }
}
