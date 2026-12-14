import {expect,it} from "vitest";
import {WebviewRelay} from "../../src/bridge/relay.ts";
import {MEMORY_ROUTES} from "../../src/memory/routes.ts";
it("grants memory controls and source-session inspection without arbitrary commands, secrets or config writes",async()=>{
 const calls:string[]=[],messages:unknown[]=[];const relay=new WebviewRelay({call:async route=>{calls.push(route);return {ok:true,value:{}};}}),port={postMessage:(message:unknown)=>{messages.push(message);return true;}};const detach=relay.attach(port,{routes:MEMORY_ROUTES});
 try{for(const route of ["listMemory","reviewMemory","draftMemory","listSessions","executeCommand","putSecret","putRoles","putJobControl"])relay.receive(port,{type:"core.call",id:route,route,request:{}});await Promise.resolve();await Promise.resolve();expect(calls).toEqual(["listMemory","reviewMemory","draftMemory","listSessions"]);for(const id of ["executeCommand","putSecret","putRoles","putJobControl"])expect(messages).toContainEqual({type:"result",id,result:{ok:false,error:{status:403,code:"forbidden",message:`This view can't call ${id}.`}}});}finally{detach();}
});
