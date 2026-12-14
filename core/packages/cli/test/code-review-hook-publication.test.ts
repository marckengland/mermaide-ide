import { mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect,it } from "vitest";
import { publishReviewHook } from "../src/code-review/hook-publish.ts";
it("publishes only complete executable bytes with no replacement and preserves the occupied hook",async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),"review-publish-"))),directory=join(root,"hooks");await mkdir(directory);const script="#!/bin/sh\nexit 1\n";
 try{let observed=false;await publishReviewHook({directory,script,beforePublish:async()=>{observed=true;expect((await readdir(directory)).includes("pre-commit")).toBe(false);}});expect(observed).toBe(true);expect(await readFile(join(directory,"pre-commit"),"utf8")).toBe(script);await expect(publishReviewHook({directory,script:"#!/bin/sh\nexit 0\n"})).rejects.toThrow();expect(await readFile(join(directory,"pre-commit"),"utf8")).toBe(script);}finally{await rm(root,{recursive:true,force:true});}
});
it("does not follow a swapped hook parent and leaves no executable final hook after staging failure",async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),"review-publish-race-"))),directory=join(root,"hooks"),outside=join(root,"outside"),retained=join(root,"retained");await mkdir(directory);await mkdir(outside);
 try{await expect(publishReviewHook({directory,script:"#!/bin/sh\nexit 1\n",beforePublish:async()=>{await rename(directory,retained);await symlink(outside,directory);}})).rejects.toThrow();expect(await readdir(outside)).toEqual([]);expect((await readdir(retained)).includes("pre-commit")).toBe(false);
 await expect(publishReviewHook({directory:outside,script:"#!/bin/sh\nexit 1\n",beforePublish:async()=>{throw new Error("Injected write-stage failure");}})).rejects.toThrow();expect(await readdir(outside)).toEqual([]);
 }finally{await rm(root,{recursive:true,force:true});}
});
