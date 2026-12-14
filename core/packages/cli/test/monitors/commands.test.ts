import { expect,it } from "vitest";
import { parseCommand } from "../../src/args.ts";
it("parses monitor admission and revision-bound enable/disable controls without starting Core",()=>{
 expect(parseCommand(["monitors","list","--json"])).toMatchObject({ok:true,command:{kind:"monitors",args:{action:"list",json:true}}});
 expect(parseCommand(["monitors","add","monitor.json"])).toMatchObject({ok:true,command:{args:{action:"add",file:"monitor.json"}}});
 const id="mon_"+"a".repeat(32);
 expect(parseCommand(["monitors","remove",id,"--revision","2"])).toMatchObject({ok:true,command:{args:{action:"remove",id,revision:2}}});
 expect(parseCommand(["monitors","disable",id,"--revision","2"])).toMatchObject({ok:true,command:{args:{action:"disable",id,revision:2}}});
 for(const args of [["add"],["disable",id],["enable","../bad","--revision","1"],["list","extra"],["unknown"]])expect(parseCommand(["monitors",...args]).ok).toBe(false);
});
