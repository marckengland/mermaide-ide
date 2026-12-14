import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { BillingConfiguration,BillingPreview,BillingImports } from '@mermaide/protocol';
import { Keychain } from '@mermaide/keychain';
import { ProviderDirectory,ProviderFactory } from '@mermaide/providers';
import { openTelemetryStore } from '@mermaide/telemetry';
import { expect,it } from 'vitest';
import { createBillingRuntime } from '../../cli/src/billing-runtime.ts';
import { memoryBackend } from '../../keychain/test/support/memory.ts';
import { harness } from '../../engine/test/support/scripted.ts';
import { createServer,listenLoopback } from '../src/server.ts';
import { testCatalog } from './support/catalog.ts';
it('authenticates billing operations, binds import approval and settings revisions, and performs no provider requests on reads',async()=>{
 const h=harness({}),token='a'.repeat(43),hash='0'.repeat(32),{service:catalog,egress,dir}=testCatalog(),keychain=new Keychain({backend:memoryBackend()}),path=join(dir,'telemetry.db'),telemetry=openTelemetryStore(path);
 const factory=new ProviderFactory({catalog:catalog.catalog,egress,keychain,env:{}}),billing=createBillingRuntime({path,workspaceHash:hash,factory,catalog:()=>catalog.catalog,egress,keychain});
 const server=createServer({engine:h.engine,token,version:'0.0.0',catalog,secrets:keychain,telemetry,billing,providers:new ProviderDirectory({catalog:catalog.catalog,keychain,egress,env:{}}),status:{workspace:dir,workspaceHash:hash,pid:1,startedAt:'2026-11-05T00:00:00.000Z'}});
 try{
  const base=`http://127.0.0.1:${await listenLoopback(server,0)}/mermaide/v1/billing`,call=(path:string,method='GET',body?:unknown)=>fetch(base+path,{method,headers:{authorization:'Bearer '+token,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
  for(const suffix of ['/settings','/accounts','/imports'])expect((await fetch(base+suffix)).status).toBe(401);
  const initial=await call('/settings');expect(initial.status).toBe(200);const config=BillingConfiguration.parse(await initial.json());
  expect((await call('/accounts')).status).toBe(200);expect((await call('/imports')).status).toBe(200);
  expect((await call('/settings','PUT',{expectedRevision:0,balances:[],otlp:config.otlp})).status).toBe(200);expect((await call('/settings','PUT',{expectedRevision:0,balances:[],otlp:config.otlp})).status).toBe(409);
  const source={format:'openai',provider:'acme',scope:'workspace',from:'2026-11-01',to:'2026-11-02',basis:'billed',columns:{date:'Date',model:null,cost:'Cost',currency:null},csv:'Date,Cost\n2026-11-01,0\n'};
  const preview=await call('/preview','POST',source);expect(preview.status).toBe(200);const value=BillingPreview.parse(await preview.json());
  expect((await call('/imports','POST',{source,approvalHash:'f'.repeat(64)})).status).toBe(409);
  expect((await call('/imports','POST',{source,approvalHash:value.approvalHash})).status).toBe(200);
  const imported=BillingImports.parse(await(await call('/imports')).json());expect(imported.imports).toHaveLength(1);expect(JSON.stringify(imported)).not.toContain('Date,Cost');
  expect((await call('/otlp/export','POST',{expectedRevision:1})).status).toBe(400);expect(h.engine.turns.list(h.sessionId)).toMatchObject({ok:true,value:[]});
 }finally{await server.close();await billing.close();telemetry.close();await h.engine.close();h.db.close();await egress.close();rmSync(dir,{recursive:true,force:true});}
});
