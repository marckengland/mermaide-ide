import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { dirname,join } from 'node:path';
import { BillingAccounts,BillingConfiguration,BillingPreview } from '@mermaide/protocol';
import { afterEach,expect,it } from 'vitest';
import { startCore,type Cleanup } from './support/live-core.ts';
const cleanup:Cleanup[]=[];afterEach(async()=>{for(const f of cleanup.splice(0).reverse())await f();});
it('reloads edited provider origins before resolving credentials and makes old reconciliation approval stale',async()=>{
 const origins: {url:string;keys:unknown[]}[]=[];
 for(let index=0;index<2;index++){const keys:unknown[]=[],server=createServer((req,res)=>{keys.push(req.headers.authorization);res.end(JSON.stringify({is_available:true,balance_infos:[{currency:'USD',total_balance:'2',granted_balance:'0',topped_up_balance:'2'}]}));});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));cleanup.push(()=>new Promise<void>(r=>server.close(()=>r())));const address=server.address();if(!address||typeof address==='string')throw Error('port');origins.push({url:`http://127.0.0.1:${address.port}/v1`,keys});}
 const models=(api:string,balance:string)=>`version: 1\nproviders:\n  fake: { sdk: openai-compatible, api: '${api}', env: [FAKE_API_KEY] }\n  deepseek: { sdk: deepseek, api: '${balance}', env: [DEEPSEEK_API_KEY] }\nmodels:\n  fake/model-1: { price: { input: 2, output: 8 } }\nroles:\n  default: [fake/model-1]\n`;let modelText='';
 const core=await startCore(cleanup,{replies:[],env:{DEEPSEEK_API_KEY:'old-fixture-key'},models:api=>(modelText=models(api,origins[0]!.url))});
 const call=async(route:Parameters<typeof core.bridge.call>[0],request:unknown={})=>{const result=await core.bridge.call(route,request);if(!result.ok)throw Error(result.error.message);return result.value;};
 const config=BillingConfiguration.parse(await call('getBillingConfiguration'));await call('putBillingConfiguration',{body:{expectedRevision:0,balances:[{provider:'deepseek',adapter:'deepseek',credentialRef:null}],otlp:config.otlp}});
 const source={format:'openai',provider:'deepseek',scope:'workspace',basis:'billed',from:'2026-11-01',to:'2026-11-02',columns:{date:'Date',model:null,cost:'Cost',currency:null},csv:'Date,Cost\n2026-11-01,0\n'};
 const preview=BillingPreview.parse(await call('previewBillingImport',{body:source}));writeFileSync(join(dirname(core.workspace),'models.yaml'),modelText.replace(origins[0]!.url,origins[1]!.url));await call('putSecret',{params:{name:'provider:deepseek'},body:{value:'new-fixture-key'}});
 const report=BillingAccounts.parse(await call('refreshBillingBalance',{body:{provider:'deepseek',expectedRevision:1}}));expect(report.accounts[0]?.state).toBe('fresh');expect(origins[0]!.keys).toEqual([]);expect(origins[1]!.keys).toEqual(['Bearer new-fixture-key']);
 const old=await core.bridge.call('confirmBillingImport',{body:{source,approvalHash:preview.approvalHash}});expect(old).toMatchObject({ok:false,error:{status:409}});
 writeFileSync(join(dirname(core.workspace),'models.yaml'),'invalid: [');const invalid=await core.bridge.call('refreshBillingBalance',{body:{provider:'deepseek',expectedRevision:1}});expect(invalid.ok).toBe(false);expect(origins[1]!.keys).toHaveLength(1);expect(core.bodies).toEqual([]);
},30000);
