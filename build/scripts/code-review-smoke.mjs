import { existsSync,readFileSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { CodeReviewRun,RoleConfig,Session,Turn,createClient } from '@mermaide/protocol';
import { requestAttachCredentials } from '../../core/packages/cli/src/attach-broker.ts';
import { readRunFile,runFilePath,workspaceHash } from '../../core/packages/cli/src/runfile.ts';
const path='review/code-review-smoke.ts';let authorCalls=0;
export function codeReviewReply(raw) {
 let body;try{body=JSON.parse(raw);}catch{return;}
 const reply=value=>({delta:{role:'assistant',content:JSON.stringify(value)},finish:'stop'});
 if(body.model==='review-author-smoke') {
  if(authorCalls++===0)return {delta:{role:'assistant',tool_calls:[{index:0,id:'code-review-author-write',type:'function',function:{name:'write',arguments:JSON.stringify({path,content:'const input = req.query.id;\nreturn db.query(input);\n'})}}]},finish:'tool_calls'};
  return {delta:{role:'assistant',content:'Authored isolated review fixture.'},finish:'stop'};
 }
 if(body.model==='reviewer-smoke')return reply({summary:'Candidate',findings:[{path,side:'after',line:2,severity:'P1',category:'security',message:'Packaged independently verified SQL flow',suggestion:'Use a parameterized query.'}]});
 if(body.model==='security-verifier-smoke')return reply({reproduced:true,summary:'Checked the captured source and sink independently.',trace:[{path,side:'after',line:1,quote:'const input = req.query.id;',explanation:'Untrusted query source'},{path,side:'after',line:2,quote:'return db.query(input);',explanation:'SQL sink'}]});
}
export async function verifyCodeReview({workbench,workspace,dataDir,check,waitFor,runCommand,connectWebview,modelCalls}) {
 const run=readRunFile(runFilePath(dataDir,workspaceHash(workspace)));if(!run)throw Error('Code review smoke has no owning Core.');const attached=await requestAttachCredentials({dataDir,run}),client=createClient({baseUrl:`http://127.0.0.1:${attached.run.port}`,token:attached.token});
 const call=async(route,request={})=>{const response=await client.call(route,request);if(!response.ok)throw Error(response.error.message);return response.value;};
 const original=RoleConfig.parse(await call('getRoles')),before=modelCalls(),ignore=join(workspace,".gitignore"),originalIgnore=existsSync(ignore)?readFileSync(ignore,"utf8"):null;let panel;
 try {
  if(originalIgnore!==null)writeFileSync(ignore,originalIgnore+"\n!/review/\n!/review/code-review-smoke.ts\n");
  await call('putRoles',{body:{roles:{...original.roles,review:['fake/reviewer-smoke','fake/security-verifier-smoke']}}});
  const session=Session.parse(await call('createSession',{body:{title:'Packaged independent review',mode:'autopilot',model:'fake/review-author-smoke'}})),turn=Turn.parse(await call('createTurn',{params:{id:session.id},body:{prompt:'Write the isolated review fixture.'}}));
  if(!await waitFor(async()=>Turn.parse(await call('getTurn',{params:{id:turn.id}})).state==='completed',30000))throw Error('Code review author did not finish.');
  const start=CodeReviewRun.parse(await call('startCodeReview',{body:{target:{kind:'session',sessionId:session.id},mode:'security'}}));let ended=start;
  if(!await waitFor(async()=>{ended=CodeReviewRun.parse(await call('getCodeReview',{params:{id:start.id}}));return !['queued','running'].includes(ended.state);},30000))throw Error('Packaged review did not finish.');
  check(ended.state==='completed'&&ended.findings[0]?.status==='confirmed'&&ended.findings[0]?.verifier==='fake/security-verifier-smoke','packaged review confirms only independently checked security evidence');
  check(ended.reviewers[0]==='fake/reviewer-smoke'&&ended.authors.includes('fake/review-author-smoke'),'packaged author and reviewer model identities differ');
  await runCommand(workbench,'Mermaide: Code Reviews');panel=await waitFor(()=>connectWebview(workbench.port,'Mermaide Code Reviews'),30000);if(!panel)throw Error('Code Reviews panel did not open.');
  if(!await waitFor(()=>panel.evaluate(`document.body.textContent.includes(${JSON.stringify(ended.id)})&&document.body.textContent.includes('Packaged independently verified SQL flow')`),15000))throw Error('Packaged review summary missing.');
  check(true,'packaged review panel shows persisted coverage and confirmed findings');
  await panel.evaluate("[...document.querySelectorAll('button')].find(node=>node.textContent.trim()==='Open native comment').click()");
  check(Boolean(await waitFor(()=>workbench.evaluate("document.body.textContent.includes('Packaged independently verified SQL flow')&&[...document.querySelectorAll('.tab .label-name')].some(node=>node.textContent.includes('code-review-smoke.ts'))"),15000)),'packaged VS Code comments open the exact read-only captured source');
  check(modelCalls()===before+4,'packaged review uses two author calls, one reviewer and one verifier; reading and comments add none');
 }finally{try{await call('putRoles',{body:{roles:original.roles}});}finally{if(originalIgnore!==null)writeFileSync(ignore,originalIgnore);panel?.close();}}
}
