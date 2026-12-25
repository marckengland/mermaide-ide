import { execFileSync } from "node:child_process";
import { mkdtempSync,realpathSync,rmSync,writeFileSync,readFileSync,symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,expect,it } from "vitest";
import { captureGitReview } from "../src/code-review/source-git.ts";
const dirs:string[]=[];afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
function fixture(){const root=realpathSync.native(mkdtempSync(join(tmpdir(),"review-git-")));dirs.push(root);const git=(...args:string[])=>execFileSync("git",["-C",root,...args],{encoding:"utf8",env:{...process.env,GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",GIT_CONFIG_NOSYSTEM:"1",GIT_AUTHOR_NAME:"Fixture",GIT_AUTHOR_EMAIL:"fixture@example.invalid",GIT_COMMITTER_NAME:"Fixture",GIT_COMMITTER_EMAIL:"fixture@example.invalid"}});git("init","--initial-branch=main");return{root,git};}
it("captures the exact staged bytes, including an unborn repository, without changing the worktree or index",async()=>{
 const h=fixture();writeFileSync(join(h.root,"a.ts"),"staged\n");h.git("add","a.ts");writeFileSync(join(h.root,"a.ts"),"unstaged\n");const before=h.git("ls-files","--stage");
 const captured=await captureGitReview({workspace:h.root,target:{kind:"staged",authorModels:[]},allowed:()=>true,redact:text=>text,signal:new AbortController().signal});
 expect(captured.frames["a.ts"]).toEqual({before:null,after:"staged\n"});expect(captured.files[0]?.status).toBe("added");expect(h.git("ls-files","--stage")).toBe(before);expect(readFileSync(join(h.root,"a.ts"),"utf8")).toBe("unstaged\n");
});
it("resolves immutable commit sources and refuses excluded content, symlink blobs and unsafe refs",async()=>{
 const h=fixture();writeFileSync(join(h.root,"a.ts"),"before\n");h.git("add","a.ts");h.git("commit","-qm","base");const base=h.git("rev-parse","HEAD").trim();writeFileSync(join(h.root,"a.ts"),"after\n");h.git("add","a.ts");h.git("commit","-qm","after");
 const options={workspace:h.root,target:{kind:"git" as const,base,head:"HEAD",authorModels:[]},allowed:()=>true,redact:(text:string)=>text,signal:new AbortController().signal};
 const captured=await captureGitReview(options);expect(captured.frames["a.ts"]).toEqual({before:"before\n",after:"after\n"});expect(captured.skipped).toEqual([]);
 const denied=await captureGitReview({...options,allowed:file=>!file.endsWith("a.ts")});expect(denied.files).toEqual([]);expect(denied.skipped).toContain("a.ts");
 await expect(captureGitReview({...options,target:{...options.target,head:"--upload-pack=bad"}})).rejects.toThrow();symlinkSync("a.ts",join(h.root,"link.ts"));h.git("add","link.ts");const linked=await captureGitReview({...options,target:{kind:"staged",authorModels:[]}});expect(linked.skipped).toContain("link.ts");
});
