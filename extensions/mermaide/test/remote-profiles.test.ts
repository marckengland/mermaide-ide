import { expect, it } from "vitest";
import { mkdtempSync, lstatSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MachineProfiles } from "../src/remote/profiles.ts";
it("persists reviewed targets across UI hosts with private permissions and rejects links or unknown authorities", async () => {
 const root=mkdtempSync(join(tmpdir(),"ssh-profiles-")),directory=join(root,"profiles"),id="a".repeat(32),target={host:"fixture",workspace:"/remote/project",core:"/opt/core",server:"/opt/server"};
 try { const first=new MachineProfiles(directory); await first.put(id,target); const second=new MachineProfiles(directory); expect(second.get(id)).toEqual(target); expect(lstatSync(join(directory,id+".json")).mode&0o777).toBe(0o600); expect(second.get("../other")).toBeUndefined(); expect(second.get("b".repeat(32))).toBeUndefined(); symlinkSync(join(directory,id+".json"),join(directory,"c".repeat(32)+".json")); expect(second.get("c".repeat(32))).toBeUndefined(); }finally{rmSync(root,{recursive:true,force:true});}
});
