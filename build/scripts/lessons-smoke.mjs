import {MemoryList,DecisionSettingsReport} from '@mermaide/protocol';
const lessonText='Before retrying TypeScript compilation, inspect the compiler error.';
const observations=[];
export function lessonsReply(raw){
 let body;try{body=JSON.parse(raw);}catch{return;}
 const item=body.messages?.filter(message=>message.role==='user').at(-1),last=typeof item?.content==='string'?item.content:JSON.stringify(item?.content??'');
 const reply=text=>({delta:{role:'assistant',content:text},finish:'stop'});
 if(last.includes('MERMAIDE_LESSON_DRAFT'))return reply(JSON.stringify({content:lessonText,evidence:['Explicit user correction of the preceding turn.'],strength:0.9,applicability:'When TypeScript compilation fails.',action:'Inspect the actual compiler error before retrying.',verificationMethod:'Explicit user correction; no successful-fix claim.'}));
 if(last.includes('Is this user message an explicit correction')&&last.includes('MERMAIDE_LESSON_CORRECTION'))return reply(JSON.stringify({answers:{q0:{selected:'1',probabilities:{'0':0.05,'1':0.95}}}}));
 if(last.startsWith('MERMAIDE_LESSON_CORRECTION'))return reply('I will inspect the actual compiler error.');
 if(last.startsWith('MERMAIDE_LESSON_USE')){observations.push(raw.includes(lessonText));return reply('The lesson boundary was checked.');}
}
export async function verifyLessons({call,turn,session,panel,click,fill,check,waitFor,modelCalls,owned}){
 const before=modelCalls(),original=MemoryList.parse(await call('listMemory')).settings,settings=DecisionSettingsReport.parse(await call('getDecisionSettings')),point=settings.settings.find(row=>row.point==='correction_detect');observations.splice(0);
 const restoreDecision=async()=>{const current=DecisionSettingsReport.parse(await call('getDecisionSettings')).settings.find(row=>row.point==='correction_detect');if(current&&(current.mode!==(point?.mode??'off')||current.timeoutMs!==(point?.timeoutMs??current.timeoutMs)))await call('putDecisionSettings',{body:{point:'correction_detect',mode:point?.mode??'off',timeoutMs:point?.timeoutMs??current.timeoutMs,expectedRevision:current.revision}});};
 try{
  await call('putDecisionSettings',{body:{point:'correction_detect',mode:'on',expectedRevision:point?.revision??0}});await call('putMemorySettings',{body:{...original,enabled:true,autoLessons:true}});
  await turn(session.id,'MERMAIDE_LESSON_CORRECTION: No, inspect the actual TypeScript compiler error before retrying.');
  const proposed=await waitFor(async()=>MemoryList.parse(await call('listMemory')).entries.find(row=>row.draft?.kind==='lesson'&&row.draft.content===lessonText),30000);if(!proposed)throw Error('Automatic correction lesson did not arrive.');owned.push(proposed.id);
  check(proposed.status==='proposed'&&proposed.applications===0&&modelCalls()===before+3,'packaged explicit correction uses one primary, one detector and one cheap draft; approval stays pending');
  await call('putMemorySettings',{body:{...original,enabled:true,autoLessons:false}});await restoreDecision();
  await click(lessonText);await click('Approve memory');if(!await waitFor(async()=>MemoryList.parse(await call('listMemory')).entries.find(row=>row.id===proposed.id)?.status==='approved',15000))throw Error('Lesson approval did not settle.');
  await turn(session.id,'MERMAIDE_LESSON_USE_APPROVED: Use the TypeScript lesson.');const applied=MemoryList.parse(await call('listMemory')).entries.find(row=>row.id===proposed.id);check(observations.at(-1)===true&&applied?.applications===1,'packaged approved lesson reaches a real request and records one confirmed application');
  await call('getPromptContext',{params:{id:session.id}});await call('getPromptContext',{params:{id:session.id}});check(MemoryList.parse(await call('listMemory')).entries.find(row=>row.id===proposed.id)?.applications===1,'packaged prompt previews do not fabricate lesson application counts');
  if(!await waitFor(()=>panel.evaluate('Boolean([...document.querySelectorAll("textarea")].find(node=>node.getAttribute("aria-label")==="Outcome verification method"))'),15000))throw Error('Lesson outcome editor did not load.');
  await panel.evaluate('(()=>{const input=[...document.querySelectorAll("select")].find(node=>node.getAttribute("aria-label")==="Outcome");input.value="reopened";input.dispatchEvent(new Event("change",{bubbles:true}));})()');await fill('Outcome verification method','The user reopened the source because the problem persists.');await fill('Outcome evidence','Explicit packaged user reopening.');await click('Record outcome');
  if(!await waitFor(async()=>MemoryList.parse(await call('listMemory')).outcomes.some(row=>row.turnId===proposed.draft.lesson.source.turnId&&row.outcome==='reopened'),15000))throw Error('Explicit reopening did not persist.');
  await turn(session.id,'MERMAIDE_LESSON_USE_REOPENED: Use the TypeScript lesson.');check(observations.at(-1)===false,'packaged reopened source cannot support recalled lesson evidence');
  await click('Reject proposal');await click('Delete memory');if(!await waitFor(async()=>!MemoryList.parse(await call('listMemory')).entries.some(row=>row.id===proposed.id),15000))throw Error('Lesson deletion did not settle.');check(modelCalls()===before+5,'packaged lesson inspection, approval, counters, reopening, rejection and deletion make no additional model calls');
 }finally{await call('putMemorySettings',{body:original});await restoreDecision();}
}
