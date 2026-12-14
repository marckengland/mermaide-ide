import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Catalog } from '@mermaide/catalog';
import { Egress } from '@mermaide/egress';
import { Keychain } from '@mermaide/keychain';
import { ProviderFactory } from '@mermaide/providers';
import { expect,it } from 'vitest';
import { createBillingRuntime } from '../src/billing-runtime.ts';
it.each(['balance','metrics'] as const)('closes a pending %s credential prompt promptly and never resumes work after a late answer',async kind=>{
 const dir=mkdtempSync(join(tmpdir(),'billing-cancel-'));let release:((value:string)=>void)|undefined;let reads=0,requests=0;
 const keychain=new Keychain({backend:{get:async()=>{reads++;return new Promise<string>(resolve=>{release=resolve;});},set:async()=>{},delete:async()=>false}}),catalog=new Catalog({bundled:{version:1,providers:{deepseek:{sdk:'deepseek',api:'https://api.deepseek.com/v1'}},models:{'deepseek/test':{}}}}),egress=new Egress({auditLog:join(dir,'audit'),localOnly:true});
 const originalFetch=egress.fetch.bind(egress);egress.fetch=async(...args)=>{requests++;return originalFetch(...args);};
 const factory=new ProviderFactory({catalog,keychain,egress,env:{}}),runtime=createBillingRuntime({path:join(dir,'telemetry.db'),workspaceHash:'a'.repeat(32),catalog:()=>catalog,factory,egress,keychain});
 try{const initial=runtime.configuration();runtime.configure({expectedRevision:0,balances:[{provider:'deepseek',adapter:'deepseek',credentialRef:null}],otlp:{...initial.otlp,enabled:true,endpoint:'https://collector.example/v1/metrics',credentialRef:'billing:collector'}});
  const pending=kind==='balance'?runtime.refresh('deepseek',1):runtime.exportNow(1),rejected=expect(pending).rejects.toThrow(/abort|cancel|unsuccessful/i);await expect.poll(()=>reads).toBe(1);
  const closed=runtime.close();let done=false;void closed.then(()=>{done=true;});await expect.poll(()=>done,{timeout:500}).toBe(true);release?.('late-secret-canary');await rejected;await closed;await new Promise(resolve=>setTimeout(resolve,20));expect(requests).toBe(0);
 }finally{release?.('late-secret-canary');await runtime.close();await egress.close();rmSync(dir,{recursive:true,force:true});}
});
