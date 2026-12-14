import type { CatalogService } from "@mermaide/catalog";
import { reviewHash, type ReviewProfile } from "@mermaide/engine";
import type { ProviderFactory } from "@mermaide/providers";

export function createCodeReviewProfile(options: {
 readonly catalog:CatalogService;
 readonly factory:Pick<ProviderFactory,"client"|"identity">;
 readonly available:()=>boolean;
 readonly localOnly:()=>boolean;
 readonly isLocal:(id:string)=>boolean;
}): (signal:AbortSignal)=>Promise<ReviewProfile> {
 const {catalog,factory}=options;
 const selection=()=>{
  if(!options.available())throw new Error("Code review is unavailable during shutdown or data maintenance.");
  if(!catalog.reloadUser().ok)throw new Error("Review settings could not be refreshed.");
  const candidates=[...new Set(catalog.roles().review??[])].map(id=>({
   id,local:options.isLocal(id),model:catalog.catalog.model(id),provider:catalog.catalog.provider(id.split("/")[0]!),
  }));
  return {candidates,localOnly:options.localOnly()};
 };
 return async signal=>{
  signal.throwIfAborted();
  const selected=selection(),selectionIdentity=reviewHash(selected);
  const configured=selected.candidates.map(candidate=>candidate.id),models:string[]=[];
  for(const candidate of selected.candidates){
   signal.throwIfAborted();
   if((!selected.localOnly||candidate.local)&&(await factory.client(candidate.id)).ok)models.push(candidate.id);
  }
  signal.throwIfAborted();
  const identities=()=>configured.map(id=>factory.identity(id));
  const resolved=identities(),resolvedIdentity=reviewHash(resolved);
  const definitions=selected.candidates.flatMap(({id,model,provider},index)=>
   models.includes(id)?[{model,provider,identity:resolved[index]}]:[]);
  return {
   models,
   identity:reviewHash({configured,models,localOnly:selected.localOnly,definitions}),
   // Source recapture is the last slow step. Reload settings and compare the resolved accounts without opening clients.
   isCurrent:()=>{
    try{return reviewHash(selection())===selectionIdentity&&reviewHash(identities())===resolvedIdentity;}
    catch{return false;}
   },
  };
 };
}
