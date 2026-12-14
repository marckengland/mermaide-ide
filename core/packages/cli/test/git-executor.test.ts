import { expect,it } from 'vitest';
import { gitExecutor } from '../src/git-workflow/executor.ts';
const verdict=(decision:'allow'|'deny'|'ask')=>({decision,reason:'fixture policy',source:'default' as const,suggestions:[],alternatives:[]});
it('redacts CLI stdout and errors before exposing a Git workflow result',async()=>{
 const canary='fixture-private-token',redact=(value:string)=>value.replaceAll(canary,'[redacted]');
 const execute=gitExecutor({workspace:'/fixture',policy:{evaluate:()=>verdict('allow')},approve:async()=>({kind:'allowed'}),redact,run:async()=>({kind:'exited',code:0,stdout:'url\n'+canary,stderr:'',sandboxed:true})});
 expect(await execute('gh pr create','ses_fixture')).toBe('url\n[redacted]');
 const fail=gitExecutor({workspace:'/fixture',policy:{evaluate:()=>verdict('allow')},approve:async()=>({kind:'allowed'}),redact,run:async()=>({kind:'exited',code:1,stdout:'',stderr:canary,sandboxed:true})});
 await expect(fail('gh pr create','ses_fixture')).rejects.toThrow('[redacted]');
});
it('keeps stderr diagnostics out of publication confirmation',async()=>{
 const execute=gitExecutor({workspace:'/fixture',policy:{evaluate:()=>verdict('allow')},approve:async()=>({kind:'allowed'}),redact:value=>value,run:async()=>({kind:'exited',code:0,stdout:'',stderr:'https://github.com/fixture/repo/pull/1',sandboxed:true})});
 expect(await execute('gh pr create','ses_fixture',undefined,false,undefined,['github.com:443'])).toBe('');
});
it('asks for every push and revalidates exact state after approval before executing',async()=>{
 const events:string[]=[];const execute=gitExecutor({workspace:'/fixture',policy:{evaluate:()=>{events.push('policy');return verdict('allow');}},approve:async ask=>{expect(ask.alwaysAllow).toEqual([]);events.push('approve');return{kind:'allowed'};},redact:value=>value,run:async()=>{events.push('execute');return{kind:'exited',code:0,stdout:'done',stderr:'',sandboxed:true};}});
 await execute('git push approved-sha:refs/heads/feature','ses_fixture',undefined,true,async()=>{events.push('current');});expect(events).toEqual(['policy','approve','policy','current','execute']);
});
it('does not execute after stale source or a newly restrictive policy',async()=>{
 let executed=false,count=0;const execute=gitExecutor({workspace:'/fixture',policy:{evaluate:()=>verdict(++count===1?'allow':'ask')},approve:async()=>({kind:'allowed'}),redact:value=>value,run:async()=>{executed=true;return{kind:'exited',code:0,stdout:'',stderr:'',sandboxed:true};}});
 await expect(execute('git commit','ses_fixture')).rejects.toThrow(/policy changed/i);expect(executed).toBe(false);
});
