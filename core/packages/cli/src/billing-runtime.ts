import { createHash } from 'node:crypto';
import type { Catalog } from '@mermaide/catalog';
import type { Egress } from '@mermaide/egress';
import type { Keychain } from '@mermaide/keychain';
import { BillingAccounts, BillingConfiguration, type BillingSource, type PutBillingConfiguration, type OtlpExportResult } from '@mermaide/protocol';
import type { ProviderFactory } from '@mermaide/providers';
import { openAccountStore, openBillingStore, rateLimited } from '@mermaide/telemetry';
import { boundedJson, checkedEndpoint, fetchProviderBalance } from './billing-transport.ts';
const conflict=()=>Object.assign(new Error('Billing configuration changed; reload and review it.'),{code:'conflict'});

/** Stop awaiting a credential prompt without allowing a late answer to resume the job. */
function cancellable<T>(pending:Promise<T>,signal:AbortSignal):Promise<T> {
 return new Promise<T>((resolve,reject)=>{
  const abort=()=>{signal.removeEventListener('abort',abort);reject(signal.reason);};
  if(signal.aborted){pending.catch(()=>undefined);reject(signal.reason);return;}
  signal.addEventListener('abort',abort,{once:true});
  pending.then(value=>{signal.removeEventListener('abort',abort);resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(error);});
 });
}
export interface BillingRuntimeOptions { path:string;workspaceHash:string;factory:ProviderFactory;catalog:()=>Catalog;egress:Egress;keychain:Keychain;maintenance?:()=>boolean;clock?:()=>number; }
export function createBillingRuntime(options:BillingRuntimeOptions) {
 const accounts=openAccountStore(options.path),now=options.clock??Date.now;
 let reconciliation:ReturnType<typeof openBillingStore>;
 try { reconciliation=openBillingStore(options.path,{workspaceHash:options.workspaceHash,identity:provider=>createHash('sha256').update(JSON.stringify(options.catalog().provider(provider))).digest('hex')}); }
 catch(error){accounts.close();throw error;}
 let closed=false,revision=accounts.configuration(options.workspaceHash).revision;
 let due=now()+accounts.configuration(options.workspaceHash).otlp.intervalSeconds*1000;
 const jobs=new Set<AbortController>();let exporting:Promise<OtlpExportResult>|undefined;
 const configuration=()=>accounts.configuration(options.workspaceHash);
 const check=(expected:number)=>{ if(closed||options.maintenance?.())throw new Error('Billing operations are paused.');const config=configuration();if(config.revision!==expected)throw conflict();return config; };
 const cancel=()=>{for(const job of jobs)job.abort();};
 const job=async<T>(run:(signal:AbortSignal)=>Promise<T>)=>{const owner=new AbortController();jobs.add(owner);try{return await run(owner.signal);}finally{jobs.delete(owner);}};
 const exportNow=(expected:number):Promise<OtlpExportResult>=>{
  const config=check(expected);if(!config.otlp.enabled||!config.otlp.endpoint)return Promise.reject(new Error('OTLP export is disabled.'));
  if(exporting)return exporting;
  exporting=job(async signal=>{
   const endpoint=checkedEndpoint(config.otlp.endpoint!);let authorization:string|undefined;
   if(config.otlp.credentialRef){const secret=await cancellable(options.keychain.get(config.otlp.credentialRef),signal);if(!secret.ok||!secret.value)throw new Error('The named collector credential is unavailable.');authorization='Bearer '+secret.value;}
   check(expected);signal.throwIfAborted();
   const snapshot=accounts.metrics(options.workspaceHash,now());
   const response=await options.egress.fetch(endpoint.href,{purpose:'telemetry',method:'POST',redirect:'error',headers:{'content-type':'application/json',...(authorization?{authorization}:{})},body:JSON.stringify(snapshot.payload),signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])});
   if(!response.ok){await response.body?.cancel();throw new Error('Collector returned HTTP '+response.status+'.');}
   const body=await boundedJson(response);
   if(typeof body!=='object'||body===null||Array.isArray(body))throw new Error('Invalid collector response.');
   if('partialSuccess' in body && body.partialSuccess && (typeof body.partialSuccess!=='object'||Object.entries(body.partialSuccess).some(([key,value])=>key==='rejectedDataPoints'?Number(value)!==0:key==='errorMessage'?Boolean(value):true)))throw new Error('Collector reported partial success; metrics were not fully accepted.');
   check(expected);signal.throwIfAborted();return{exportedAt:new Date(now()).toISOString(),calls:snapshot.calls,metrics:snapshot.metrics};
  }).catch(error=>{if((error as {code?:unknown})?.code==='conflict')throw error;throw new Error('OTLP export failed: '+(error instanceof Error&&/^(Collector|Invalid collector|The named|Metrics|Billing)/.test(error.message)?error.message:'request was refused, cancelled, or unsuccessful.'));}).finally(()=>{exporting=undefined;due=now()+configuration().otlp.intervalSeconds*1000;});
  return exporting;
 };
 const timer=setInterval(()=>{
  if(closed)return;
  try{const config=configuration();if(config.revision!==revision){revision=config.revision;cancel();due=now()+config.otlp.intervalSeconds*1000;}
   if(options.maintenance?.()){cancel();return;}
   if(config.otlp.enabled&&!exporting&&now()>=due)void exportNow(config.revision).catch(()=>undefined);
  }catch{cancel();}
 },1000);timer.unref();
 return {
  workspaceHash:options.workspaceHash,accounts,
  get busy(){return jobs.size>0;},
  configuration,
  configure(input:PutBillingConfiguration):BillingConfiguration {
   if(closed||options.maintenance?.())throw new Error('Billing operations are paused.');
   for(const entry of input.balances)if(!options.catalog().provider(entry.provider))throw new Error('A selected provider is not configured.');
   const result=accounts.configure(options.workspaceHash,input);revision=result.revision;cancel();due=now()+result.otlp.intervalSeconds*1000;return result;
  },
  preview(source:BillingSource){if(!options.catalog().provider(source.provider))throw new Error('Provider is not configured.');return reconciliation.preview(source);},
  confirm(source:BillingSource,hash:string){if(closed||options.maintenance?.())throw new Error('Billing operations are paused.');if(!options.catalog().provider(source.provider))throw new Error('Provider is not configured.');return reconciliation.confirm(source,hash);},
  imports:()=>reconciliation.list(),
  async report():Promise<BillingAccounts>{
   if(closed)throw new Error("Billing operations are paused.");
   return job(async signal=>{
   options.catalog();
   const config=configuration();const listed=await Promise.all(config.balances.map(async entry=>{
    let observation=null,problem:string|null=null;
    try{const account=await cancellable(options.factory.account(entry.provider,entry.credentialRef??undefined),signal);observation=accounts.balance(entry.provider,createHash('sha256').update(account.identity+':'+entry.adapter).digest('hex'));}
    catch{signal.throwIfAborted();problem='Credentials or provider configuration are unavailable; refresh after reviewing settings.';}
    return{provider:entry.provider,adapter:entry.adapter,observation,state:observation?now()<Date.parse(observation.expiresAt)&&now()>=Date.parse(observation.observedAt)?'fresh' as const:'stale' as const:'unknown' as const,problem};
   }));
   signal.throwIfAborted();if(configuration().revision!==config.revision)throw conflict();
   const rates=options.catalog().models().slice(0,1000).flatMap(({id:model})=>{const identity=options.factory.identity(model);if(!identity)return[];const windows=accounts.windows(model,identity).filter(w=>Date.parse(w.expiresAt)>now()&&Date.parse(w.observedAt)<=now());return windows.length?[{model,windows:windows.slice(0,100),low:rateLimited(windows,now())}]:[];});
   return BillingAccounts.parse({accounts:listed,rates});
   });
  },
  async refresh(provider:string,expected:number):Promise<BillingAccounts>{
   const config=check(expected),entry=config.balances.find(row=>row.provider===provider);if(!entry)throw new Error('Choose and save a balance adapter before refreshing.');
   await job(async signal=>{const before=JSON.stringify(options.catalog().provider(provider));const account=await cancellable(options.factory.account(provider,entry.credentialRef??undefined),signal);if(JSON.stringify(options.catalog().provider(provider))!==before)throw conflict();check(expected);signal.throwIfAborted();const values=await fetchProviderBalance({adapter:entry.adapter,...account,egress:options.egress,signal});check(expected);signal.throwIfAborted();const current=await cancellable(options.factory.account(provider,entry.credentialRef??undefined),signal);if(current.identity!==account.identity)throw conflict();const at=now();accounts.recordBalance(provider,createHash('sha256').update(account.identity+':'+entry.adapter).digest('hex'),{...values,observedAt:new Date(at).toISOString(),expiresAt:new Date(at+300000).toISOString()});});
   return this.report();
  },exportNow,
  async close(){if(closed)return;closed=true;clearInterval(timer);cancel();await exporting?.catch(()=>undefined);while(jobs.size)await new Promise(resolve=>setTimeout(resolve,10));reconciliation.close();accounts.close();},
 };
}
export type BillingRuntime=ReturnType<typeof createBillingRuntime>;
