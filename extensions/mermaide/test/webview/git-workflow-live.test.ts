import { execFileSync } from 'node:child_process';
import { existsSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach,expect,it } from 'vitest';
import { GitWorkflowPlan,Session,SpecRunState,TaskReceiptList } from '@mermaide/protocol';
import { startCore,type Cleanup } from './support/live-core.ts';
const cleanups:Cleanup[]=[];afterEach(async()=>{for(const close of cleanups.splice(0).reverse())await close();});
const windows=process.platform==='win32';
it(`runs a verified spec task on its branch, commits only its edit, and ${windows?'keeps Windows Git hooks disabled':'fires both real Git shims on the same Core'}`,async()=>{
 const core=await startCore(cleanups,{models:api=>`version: 1\nproviders:\n  fake: { sdk: openai-compatible, api: '${api}', env: [FAKE_API_KEY] }\nmodels:\n  fake/task: { contextWindow: 100000, price: { input: 2, output: 8 } }\n  fake/cheap: { contextWindow: 100000, price: { input: 1, output: 2 } }\nroles:\n  default: [fake/task]\n  cheap: [fake/cheap]\n`,files:{
 '.mermaide/permissions.yaml':"version: 1\nrules:\n  - { kind: shell, pattern: '**', decision: allow }\n  - { kind: write, pattern: 'src/**', decision: allow }\n",
 '.mermaide/hooks/git.json':JSON.stringify({version:'v1',hooks:[{name:'pre',trigger:'PreCommit',action:{type:'command',command:'printf pre >> .git/core-events'}},{name:'post',trigger:'PostCommit',action:{type:'command',command:'printf post >> .git/core-events'}}]}),
 '.mermaide/specs/demo/requirements.md':'# Requirements\n### Requirement 1: Value\n#### Acceptance Criteria\n1. THE Demo SHALL write 42 to src/value.txt.\n',
 '.mermaide/specs/demo/design.md':'# Design\n## Value (R1.1)\nUse src/value.txt.\n',
 '.mermaide/specs/demo/tasks.md':'- [ ] 1. Write 42 to `src/value.txt`\n  - _Requirements: 1.1_\n',
 '.mermaide/specs/demo/spec.json':JSON.stringify({version:1,workflow:'requirements-first',phase:'executing',approvals:{requirements:null,design:null,tasks:null}}),
 },replies:[{pieces:[],pauseMs:0,toolCalls:[{id:'task-write',name:'write',args:{path:'src/value.txt',content:'42\n'}}]},{pieces:['Task complete'],pauseMs:0},{pieces:['feat: write verified value'],pauseMs:0}]});
 const call=async(route:Parameters<typeof core.bridge.call>[0],request:unknown={})=>{const result=await core.bridge.call(route,request);if(!result.ok)throw Error(result.error.message);return result.value;};
 const git=(...args:string[])=>execFileSync('git',['-C',core.workspace,...args],{encoding:'utf8',env:{...process.env,GIT_CONFIG_GLOBAL:windows?'NUL':'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim();
 git('init','-b','main');git('config','user.name','Fixture');git('config','user.email','fixture@invalid');
 await call('saveProject',{body:{text:JSON.stringify({version:1,build:'node --version',test:'node --version'}),baseSha256:null}});
 const session=Session.parse(await call('createSession',{body:{title:'Git workflow',mode:'supervised'}})),spec={id:'demo',root:'.mermaide/specs'};
 const apply=async(body:unknown)=>{const plan=GitWorkflowPlan.parse(await call('planGitWorkflow',{body}));return call('applyGitWorkflow',{body:{id:plan.id,approvalHash:plan.approvalHash,reviewed:true}});};
 await apply({action:'configure',spec,sessionId:session.id,settings:{branchPerSpec:true,commitPerTask:true,baseBranch:'main'}});
 git('add','.');git('commit','-m','fixture baseline');
 const install=()=>apply({action:'install-hooks',spec,sessionId:session.id});
 if(windows)await expect(install()).rejects.toThrow(/Git hooks are disabled on Windows/);
 else await install();
 await call('runSpecTask',{params:{id:'demo',task:'1'},query:{root:'.mermaide/specs'},body:{maxAttempts:1}});
 await expect.poll(async()=>SpecRunState.parse(await call('getSpecRun',{params:{id:'demo'},query:{root:'.mermaide/specs'}})).mode,{timeout:30000}).toBeNull();
 const receipt=TaskReceiptList.parse(await call('listTaskReceipts',{params:{id:'demo'},query:{root:'.mermaide/specs',task:'1'}})).receipts[0]!;
 expect(receipt,receipt.reason??'Verified task should have completed').toMatchObject({outcome:'passed',verification:'passed'});expect(git('branch','--show-current')).toMatch(/^mermaide\/spec\/demo-/);
 expect(git('show','--pretty=','--name-only','HEAD')).toBe('src/value.txt');expect(git('log','-1','--format=%B')).toContain('Refs: spec/demo task 1, Req 1.1');
 if(windows){
  for(const file of ['core-events','hooks/pre-commit','hooks/post-commit','hooks/.mermaide-git-hooks.json']){
   expect(existsSync(join(core.workspace,'.git',file))).toBe(false);
  }
 }else expect(readFileSync(join(core.workspace,'.git/core-events'),'utf8')).toBe('prepost');
 expect(readFileSync(join(core.workspace,'.mermaide/specs/demo/tasks.md'),'utf8')).toContain('- [x] 1.');expect(core.bodies).toHaveLength(3);
 expect((core.bodies[2] as {model:string}).model).toBe('cheap');
 const remove=()=>apply({action:'remove-hooks',spec,sessionId:session.id});
 if(windows)await expect(remove()).rejects.toThrow(/Git hooks are disabled on Windows/);
 else await remove();
},45000);
