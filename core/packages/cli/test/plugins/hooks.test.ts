import { expect,it } from 'vitest';
import { NO_HOOK_CAUSE } from '@mermaide/engine';
import { SessionId,TurnId } from '@mermaide/protocol';
import { pluginHooks } from '../../src/plugins/hooks.ts';
const sessionId=SessionId.parse('ses_00000000000000000000000001'),turnId=TurnId.parse('trn_00000000000000000000000001');
const context={sessionId,turnId,callId:'hook:guard',idempotencyKey:'hook',signal:new AbortController().signal};
it('fails closed for a busy plugin in another session and skips only exact recursion',async()=>{
 const owner={sessionId:SessionId.parse('ses_00000000000000000000000002'),turnId,callId:'tc_owner'};
 const item={kind:'hook' as const,name:'guard',trigger:'PreToolUse',run:async()=>{throw Error('must not enter busy worker');},busy:()=>true,activeCall:()=>owner};
 const base={items:[item],event:{trigger:'PreToolUse' as const,sessionId,turnId,toolCallId:'tc_other',cause:NO_HOOK_CAUSE},context,redact:(text:string)=>text};
 expect((await pluginHooks(base)).denied).toMatch(/busy/);
 expect(await pluginHooks({...base,event:{...base.event,...owner,toolCallId:owner.callId}})).toEqual({context:[],denied:null});
});
it('contains worker timeouts and unload rejections',async()=>{
 const item={kind:'hook' as const,name:'guard',trigger:'SessionStart',run:async()=>{throw Error('worker timed out or unloaded');},busy:()=>false,activeCall:()=>undefined};
 expect(await pluginHooks({items:[item],event:{trigger:'SessionStart',sessionId,cause:NO_HOOK_CAUSE},context,redact:text=>text})).toEqual({context:[],denied:'Plugin hook failed.'});
});
it('redacts quoted and multiline event values before exposing them to a hook',async()=>{
 const secret='hook-quote"value\nsecond-line';let received:unknown;
 const item={kind:'hook' as const,name:'guard',trigger:'UserPromptSubmit',run:async(input:unknown)=>{received=input;return{output:''};},busy:()=>false,activeCall:()=>undefined};
 await pluginHooks({items:[item],event:{trigger:'UserPromptSubmit',sessionId,cause:NO_HOOK_CAUSE,prompt:secret},context,redact:text=>text.replaceAll(secret,'[REDACTED]')});
 expect(received).toMatchObject({prompt:'[REDACTED]'});
});
