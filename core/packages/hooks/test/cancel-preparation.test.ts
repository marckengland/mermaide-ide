import {mkdtempSync,existsSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it} from "vitest";
import {CommandRunner} from "../src/runner.ts";
it.each(["secrets","sandbox"])("does not spawn a command cancelled during %s preparation",async stage=>{
 const root=mkdtempSync(join(tmpdir(),"command-cancel-")),marker=join(root,"effect"),controller=new AbortController();let ready!:()=>void,resume!:()=>void,released=0;
 const started=new Promise<void>(resolve=>{ready=resolve;}),hold=new Promise<void>(resolve=>{resume=resolve;});
 const runner=new CommandRunner({profile:()=>({readOnly:[],writable:[],network:{kind:"none"},denyRead:{home:root,patterns:[],paths:[]}}),secrets:{prepare:async input=>{if(stage==="secrets"){ready();await hold;}return {ok:true,value:{command:input.command!,env:{},names:[]}};}},sandbox:{wrap:async target=>{if(stage==="sandbox"){ready();await hold;}return {...target,command:target.file,sandboxed:false,release:async()=>{released++;}};}}});
 const running=runner.run({command:process.platform==="win32"?`New-Item -ItemType File '${marker.replaceAll("'","''")}'`:`touch '${marker.replaceAll("'","'\\''")}'`,cwd:root,timeoutSec:5,label:"cancel-fixture",signal:controller.signal});
 try{await started;controller.abort();resume();expect(await running).toEqual({kind:"aborted"});expect(existsSync(marker)).toBe(false);if(stage==="sandbox")expect(released).toBe(1);}finally{resume();await running;rmSync(root,{recursive:true,force:true});}
});
