import { rmSync } from "node:fs";
import { afterAll,expect,it } from "vitest";
import { HookService } from "../src/service.ts";
import { agent,hookItem,setup } from "./support.ts";
const env=await setup();afterAll(()=>rmSync(env.base,{recursive:true,force:true}));
it("suppresses configured hooks and their reminders only in isolated review workers",async()=>{
 const service=new HookService({engine:env.engine([hookItem("review-isolation",[agent("start","SessionStart","Injected startup"),agent("stop","Stop","Injected stop")])]),workspace:env.ws,ignoreSession:id=>id==="review-worker"});
 await service.sessionStarted("review-worker");expect(await service.reminders("review-worker")).toEqual([]);
 await service.sessionStarted("normal");expect((await service.reminders("normal")).map(item=>item.text)).toContain("Injected startup");
});
