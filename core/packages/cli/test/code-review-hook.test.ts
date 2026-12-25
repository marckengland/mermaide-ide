import { execFileSync } from "node:child_process";
import { existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect,it } from "vitest";
import { hookProposal,installReviewHook,parseReviewArgs } from "../src/code-review/command.ts";
it("validates review scope and requires explicit source choices",()=>{
 expect(parseReviewArgs(["--staged"]).target).toEqual({kind:"staged",authorModels:[]});
 expect(()=>parseReviewArgs(["--staged","--base","HEAD"])).toThrow();
 expect(()=>parseReviewArgs(["--base","-unsafe"])).toThrow();
 expect(parseReviewArgs(["--base","main","--head","HEAD"]).target).toEqual({kind:"git",base:"main",head:"HEAD",authorModels:[]});
});
it("shows the exact quoted hook, binds installation to its hash and preserves an existing hook",async()=>{
 const workspace=realpathSync.native(mkdtempSync(join(tmpdir(),"review hook's-")));execFileSync("git",["init","-q",workspace]);
 try{const proposal=hookProposal({workspace,dataDir:"/tmp/private data",executable:"/tmp/Node's bin",entry:"/tmp/cli's entry.js"});expect(proposal.script).toContain("review --staged");expect(proposal.script).toContain("'\\''");await expect(installReviewHook(workspace,proposal,"0".repeat(64))).rejects.toThrow();
 if(process.platform==="win32"){
  const hook=join(workspace,".git/hooks/pre-commit");
  await expect(installReviewHook(workspace,proposal,proposal.hash)).rejects.toThrow("Git hooks are disabled on Windows");expect(existsSync(hook)).toBe(false);
  writeFileSync(hook,"existing hook");await expect(installReviewHook(workspace,proposal,proposal.hash)).rejects.toThrow("Git hooks are disabled on Windows");expect(readFileSync(hook,"utf8")).toBe("existing hook");return;
 }
 await installReviewHook(workspace,proposal,proposal.hash);expect(readFileSync(join(workspace,".git/hooks/pre-commit"),"utf8")).toBe(proposal.script);
 await expect(installReviewHook(workspace,proposal,proposal.hash)).rejects.toThrow();expect(readFileSync(join(workspace,".git/hooks/pre-commit"),"utf8")).toBe(proposal.script);
 }finally{rmSync(workspace,{recursive:true,force:true});}
});
it("refuses terminal control characters in the exact hook preview",()=>{
 expect(()=>hookProposal({workspace:"/tmp/project",dataDir:"/tmp/data",executable:"/tmp/node\u001b[2J",entry:"/tmp/entry.js"})).toThrow();
});
