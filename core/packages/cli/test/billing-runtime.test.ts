import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { Catalog } from '@mermaide/catalog';
import { Egress } from '@mermaide/egress';
import { Keychain } from '@mermaide/keychain';
import { ProviderFactory } from '@mermaide/providers';
import { afterEach,expect,it } from 'vitest';
import { memoryBackend } from '../../keychain/test/support/memory.ts';
import { createBillingRuntime } from '../src/billing-runtime.ts';
const cleanup:(()=>void|Promise<void>)[]=[];afterEach(async()=>{for(const f of cleanup.splice(0).reverse())await f();});
async function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'billing-runtime-'));cleanup.push(()=>rmSync(dir,{recursive:true,force:true}));let requests=0,mode='ok';let release:(()=>void)|undefined;const payloads:unknown[]=[];
 const server=createServer(async(req,res)=>{requests++;let text='';for await(const part of req)text+=String(part);if(req.url==='/user/balance'){res.end(JSON.stringify({is_available:true,balance_infos:[{currency:'USD',total_balance:'2',granted_balance:'0',topped_up_balance:'2'}]}));return;}payloads.push(JSON.parse(text));if(mode==='hold')await new Promise<void>(resolve=>{release=resolve;});res.setHeader('content-type','application/json');res.end(mode==='partial'?JSON.stringify({partialSuccess:{rejectedDataPoints:'1',errorMessage:'no'}}):'{}');});
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));cleanup.push(()=>{release?.();return new Promise<void>(r=>server.close(()=>r()));});const address=server.address();if(!address||typeof address==='string')throw Error('port');
 const url=`http://127.0.0.1:${address.port}`,egress=new Egress({auditLog:join(dir,'audit'),localOnly:true});cleanup.push(()=>egress.close());const keychain=new Keychain({backend:memoryBackend()});await keychain.set('provider:deepseek','test-secret-canary');
 const catalog=new Catalog({bundled:{version:1,providers:{deepseek:{sdk:'deepseek',api:url+'/v1'}},models:{'deepseek/test':{maxOutput:100}}}}),factory=new ProviderFactory({catalog,egress,keychain,env:{}});
 const runtime=createBillingRuntime({path:join(dir,'telemetry.db'),workspaceHash:'a'.repeat(32),catalog:()=>catalog,factory,egress,keychain});cleanup.push(()=>runtime.close());
 return{runtime,url,payloads,setMode:(value:string)=>{mode=value;},release:()=>release?.(),get requests(){return requests;},get held(){return Boolean(release);}};
}
it('reads and refreshes explicitly, persists consent and refuses stale saves without model calls',async()=>{
 const h=await fixture(),initial=h.runtime.configuration();expect(h.requests).toBe(0);expect(await h.runtime.report()).toEqual({accounts:[],rates:[]});await expect(h.runtime.exportNow(0)).rejects.toThrow(/disabled/);expect(h.requests).toBe(0);
 const config=h.runtime.configure({expectedRevision:0,balances:[{provider:'deepseek',adapter:'deepseek',credentialRef:null}],otlp:{...initial.otlp,enabled:true,endpoint:h.url+'/v1/metrics'}});
 expect((await h.runtime.report()).accounts[0]?.state).toBe('unknown');expect(h.requests).toBe(0);expect((await h.runtime.refresh('deepseek',config.revision)).accounts[0]).toMatchObject({state:'fresh',observation:{balances:[{currency:'USD',available:2}]}});
 const exported=await h.runtime.exportNow(config.revision);expect(exported).toMatchObject({calls:0,metrics:0});expect(h.requests).toBe(2);expect(h.payloads).toHaveLength(1);
 expect(()=>h.runtime.configure({expectedRevision:0,balances:[],otlp:initial.otlp})).toThrow(/changed/);
 h.setMode('partial');await expect(h.runtime.exportNow(config.revision)).rejects.toThrow(/partial/);
});
it('disable cancels an in-flight export and prevents another dispatch',async()=>{
 const h=await fixture(),initial=h.runtime.configuration();h.runtime.configure({expectedRevision:0,balances:[],otlp:{...initial.otlp,enabled:true,endpoint:h.url+'/v1/metrics'}});h.setMode('hold');const pending=h.runtime.exportNow(1);const settled=expect(pending).rejects.toThrow(/cancel|unsuccessful/);
 await expect.poll(()=>h.held).toBe(true);h.runtime.configure({expectedRevision:1,balances:[],otlp:initial.otlp});h.release();await settled;await expect(h.runtime.exportNow(2)).rejects.toThrow(/disabled/);expect(h.requests).toBe(1);
});
