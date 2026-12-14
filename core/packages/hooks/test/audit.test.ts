import {expect,it} from "vitest";
import {CommandRunner} from "../src/runner.ts";
it("checks command audit after awaited sandbox preparation and releases the sandbox on refusal",async()=>{
 const order:string[]=[];
 const runner=new CommandRunner({sandbox:{wrap:async()=>{order.push("wrap");return {sandboxed:false,command:process.execPath,args:["-e","process.exit(91)"],cwd:process.cwd(),env:{},release:async()=>{order.push("release");}};}},profile:()=>({} as never),secrets:{prepare:async()=>({ok:true,value:{command:"ignored",env:{},names:[]}})},beforeRun:()=>{order.push("audit");throw Error("blocked");}});
 expect(await runner.run({command:"ignored",cwd:process.cwd(),timeoutSec:1,label:"test"})).toMatchObject({kind:"failed",message:expect.stringContaining("audit")});expect(order).toEqual(["wrap","audit","release"]);
});
