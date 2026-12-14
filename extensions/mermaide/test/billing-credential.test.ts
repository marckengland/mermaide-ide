import { expect,it } from 'vitest';
import { storeBillingCredential } from '../src/billing/credential.ts';
it('stores an explicitly entered billing credential through the write-only Core route without returning its value',async()=>{
 const inputs=['billing:collector','private-key-canary'],requests:unknown[]=[],notices:string[]=[];
 await storeBillingCredential({input:async()=>inputs.shift(),call:async(route,request)=>{requests.push({route,request});return{ok:true,value:{name:'billing:collector'}};},notice:message=>{notices.push(message);}});
 expect(requests).toEqual([{route:'putSecret',request:{params:{name:'billing:collector'},body:{value:'private-key-canary'}}}]);expect(notices.join(' ')).not.toContain('private-key-canary');expect(notices).toHaveLength(1);
});
it('does not accept another credential namespace or send cancelled secret entry',async()=>{
 for(const inputs of [['provider:openai','wrong-value'],['billing:test',undefined]]){let calls=0;await storeBillingCredential({input:async()=>inputs.shift(),call:async()=>{calls++;return{ok:true,value:{}};},notice:()=>{}});expect(calls).toBe(0);}
});
