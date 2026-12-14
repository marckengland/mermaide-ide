import { expect,it } from "vitest";
import { runOwnedReview } from "../src/code-review/client.ts";
it("cancels by stable operation identity after a lost start response and retries cleanup conflicts",async()=>{
 let active=false,starts=0,cancels=0;const operations:string[]=[];
 await expect(runOwnedReview({operationKey:"lost-start-fixture",target:{kind:"staged",authorModels:[]},mode:"code",timeoutSeconds:1,signal:new AbortController().signal,foreground:async()=>({start:async input=>{starts++;operations.push(input.operationKey);active=true;throw new Error("Lost start response");},get:async()=>{throw new Error("No response identity");},cancel:async()=>{throw new Error("Foreground cancellation must not be reused");}}),cleanup:async()=>({start:async()=>{throw new Error("Must never replay");},get:async()=>{throw new Error("Must cancel without a revision read");},cancel:async(id,key)=>{operations.push(key);cancels++;if(cancels===1)throw new Error("Injected conflict");active=false;return{cancelled:true,id};}}),pause:async()=>{}})).rejects.toThrow("Lost start response");
 expect(active).toBe(false);expect(starts).toBe(1);expect(cancels).toBe(2);expect(new Set(operations)).toEqual(new Set(["lost-start-fixture"]));
});
it("does not attach or start a model request after foreground cancellation",async()=>{
 const controller=new AbortController();controller.abort();let attached=false;
 await expect(runOwnedReview({operationKey:"never-started",target:{kind:"staged",authorModels:[]},mode:"code",timeoutSeconds:1,signal:controller.signal,foreground:async()=>{attached=true;throw new Error("Unexpected attach");},cleanup:async()=>{throw new Error("No operation was posted");}})).rejects.toBeDefined();expect(attached).toBe(false);
});
