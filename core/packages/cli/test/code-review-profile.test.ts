import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatalogService } from "@mermaide/catalog";
import { Egress } from "@mermaide/egress";
import { reviewHash } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { ProviderFactory } from "@mermaide/providers";
import { expect, it, vi } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { createCodeReviewProfile } from "../src/code-review/profile.ts";

it.each(["role order", "model definition", "local-only mode", "resolved account", "newly resolved reviewer", "invalid catalog", "runtime shutdown"] as const)(
 "fences the production review profile against %s without reopening clients",
 async change => {
  const directory=mkdtempSync(join(tmpdir(),"review-profile-")),userPath=join(directory,"models.yaml");
  const settings=`version: 1
providers:
  local: { local: true }
  remote: { local: false }
models:
  local/first: { maxOutput: 4096 }
  local/second: {}
  remote/third: {}
roles:
  review: [local/first, local/second, remote/third]
`;
  writeFileSync(userPath,settings);
  const egress=new Egress({auditLog:join(directory,"egress.jsonl")});
  try {
   const catalog=new CatalogService({bundledPath:undefined,userPath,feed:{url:"https://catalog.invalid",cacheDir:directory,trustedKeys:[]},egress});
   const keychain=new Keychain({backend:memoryBackend()});
   const factory=new ProviderFactory({catalog:catalog.catalog,keychain,egress,env:{}});
   const open=vi.spyOn(factory,"client");
   let localOnly=false,available=true;
   const profile=createCodeReviewProfile({
    catalog,factory,localOnly:()=>localOnly,available:()=>available,
    isLocal:id=>catalog.catalog.provider(id.split("/")[0]!)?.local===true,
   });
   const resolved=await profile(new AbortController().signal);
   const models=["local/first","local/second"];
   expect(resolved.models).toEqual(models);
   expect(resolved.identity).toBe(reviewHash({
    configured:[...models,"remote/third"],models,localOnly:false,
    definitions:models.map(id=>({model:catalog.catalog.model(id),provider:catalog.catalog.provider("local"),identity:factory.identity(id)})),
   }));
   expect(resolved.isCurrent?.()).toBe(true);
   if(change==="role order")writeFileSync(userPath,settings.replace("local/first, local/second","local/second, local/first"));
   if(change==="model definition")writeFileSync(userPath,settings.replace("4096","8192"));
   if(change==="invalid catalog")writeFileSync(userPath,"roles: [");
   if(change==="local-only mode")localOnly=true;
   if(change==="runtime shutdown")available=false;
   if(change==="resolved account"||change==="newly resolved reviewer"){
    const provider=change==="resolved account"?"local":"remote";
    expect((await keychain.set(`provider:${provider}`,"fixture-credential")).ok).toBe(true);
    // Credential changes become visible to this synchronous fence after factory resolution.
    expect((await factory.client(provider==="local"?"local/first":"remote/third")).ok).toBe(true);
   }
   const opened=open.mock.calls.length;
   expect(resolved.isCurrent?.()).toBe(false);
   expect(open).toHaveBeenCalledTimes(opened);
  }finally{await egress.close();rmSync(directory,{recursive:true,force:true});}
 },
);
