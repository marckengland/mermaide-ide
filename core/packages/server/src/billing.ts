import type { EngineError } from '@mermaide/engine';
import { err,ok,type Result,type BillingConfiguration,type PutBillingConfiguration,type BillingSource,type BillingPreview,type BillingImport,type BillingImports,type BillingAccounts,type OtlpExportResult } from '@mermaide/protocol';
export interface BillingPort {
 readonly workspaceHash:string;
 configuration():BillingConfiguration;
 configure(input:PutBillingConfiguration):BillingConfiguration;
 report():Promise<BillingAccounts>;
 refresh(provider:string,revision:number):Promise<BillingAccounts>;
 preview(source:BillingSource):BillingPreview;
 confirm(source:BillingSource,hash:string):BillingImport;
 imports():BillingImports;
 exportNow(revision:number):Promise<OtlpExportResult>;
}
export async function useBilling<T>(port:BillingPort|undefined,hash:string,run:(port:BillingPort)=>T|Promise<T>):Promise<Result<T,EngineError>> {
 if(!port||port.workspaceHash!==hash)return err({kind:'unavailable',message:'Billing storage is unavailable for this workspace.'});
 try{return ok(await run(port));}catch(error){const conflict=typeof error==='object'&&error!==null&&'code'in error&&error.code==='conflict';return err({kind:conflict?'conflict':'invalid_input',message:error instanceof Error?error.message:'Billing operation failed.'});}
}
