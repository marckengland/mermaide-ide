import { expect,it } from 'vitest';
import { SessionId,TurnId } from '@mermaide/protocol';
import { Router } from '../src/router.ts';
import { ProviderFailure,type ModelRequest } from '../src/turn/model.ts';
import { FallbackModelClient } from '../../providers/src/fallback.ts';
it('retains a model displaced only by headroom as the final pre-output fallback, without widening escalation or pin boundaries',async()=>{
 const router=new Router({available:async()=>true,rateLimited:model=>model==='acme/a'}),sessionId=SessionId.parse('ses_00000000000000000000000001'),turnId=TurnId.parse('trn_00000000000000000000000001'),input={key:'fallback-headroom',sessionId,turnId,step:1,roles:{default:['acme/a','acme/b']}};
 expect((await router.select(input)).model).toBe('acme/b');expect(router.fallbackChain(input.key)).toEqual(['acme/b','acme/a']);
 const attempted:string[]=[],client=new FallbackModelClient(router.fallbackChain(input.key).map(id=>({id,client:{async *stream(){attempted.push(id);if(id==='acme/b')throw new ProviderFailure({class:'server',retryable:true,message:'fixture unavailable'});yield{type:'text-delta' as const,text:'recovered'};}}})),()=>{});
 const request:ModelRequest={sessionId,turnId,step:1,messages:[],tools:[]};const events=[];for await(const event of client.stream(request,new AbortController().signal))events.push(event);expect(attempted).toEqual(['acme/b','acme/a']);expect(events).toContainEqual({type:'text-delta',text:'recovered'});
 router.emitted(input.key);expect(router.fallbackChain(input.key)).toEqual(['acme/b']);
});
