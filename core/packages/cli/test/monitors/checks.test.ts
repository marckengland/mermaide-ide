import { readFileSync, mkdtempSync, realpathSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { runMonitorCheck } from "../../src/monitors/checks.ts";
const roots:string[]=[];afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});
function fixture(){const root=realpathSync(mkdtempSync(join(tmpdir(),"monitor-check-")));roots.push(root);const requests:{url:string;headers:Headers}[]=[];let calls=0;
 const options={workspace:root,signal:new AbortController().signal,readAllowed:(_file:string)=>true,networkAllowed:(_url:URL)=>true,command:async(_command:string)=>{calls++;return {exitCode:1,text:"failed"};},fetch:async(url:string,init:RequestInit)=>{requests.push({url,headers:new Headers(init.headers)});return new Response("healthy");},credential:async(_reference:string)=>"fixture-secret"};
 return {root,options,requests,calls:()=>calls};}
it("checks commands and bounded regular workspace files without a model",async()=>{
 const h=fixture();expect(await runMonitorCheck({kind:"command",command:"node --version"},h.options)).toEqual({exitCode:1,text:"failed"});expect(h.calls()).toBe(1);
 writeFileSync(join(h.root,"log.txt"),"build failed");expect(await runMonitorCheck({kind:"file",path:"log.txt"},h.options)).toEqual({exists:true,text:"build failed"});expect(await runMonitorCheck({kind:"file",path:"missing"},h.options)).toEqual({exists:false});
 h.options.readAllowed=()=>false;await expect(runMonitorCheck({kind:"file",path:"log.txt"},h.options)).rejects.toThrow();
});
it("refuses links, outside paths and oversized files",async()=>{const h=fixture();symlinkSync("/etc/hosts",join(h.root,"outside"));writeFileSync(join(h.root,"large"),"x".repeat(65_537));for(const path of ["outside","../elsewhere","large"])await expect(runMonitorCheck({kind:"file",path},h.options)).rejects.toThrow();});
it("follows only admitted HTTP hops and never forwards credentials across origins",async()=>{
 const h=fixture();h.options.fetch=async(url,init)=>{h.requests.push({url,headers:new Headers(init.headers)});return h.requests.length===1?new Response(null,{status:302,headers:{location:"https://other.invalid/health"}}):new Response("down",{status:503});};
 expect(await runMonitorCheck({kind:"http",url:"https://first.invalid"},h.options)).toEqual({status:503,text:"down"});expect(h.requests).toHaveLength(2);
 h.requests.length=0;h.options.networkAllowed=url=>url.hostname!=="other.invalid";await expect(runMonitorCheck({kind:"http",url:"https://first.invalid"},h.options)).rejects.toThrow();expect(h.requests).toHaveLength(1);
});
it("normalizes PR and CI states through exact GitHub GET endpoints",async()=>{
 const h=fixture();h.options.fetch=async(url,init)=>{h.requests.push({url,headers:new Headers(init.headers)});return Response.json(url.includes("/pulls/")?{state:"closed",merged_at:"2026-11-06"}:{status:"completed",conclusion:"failure"});};
 expect(await runMonitorCheck({kind:"pr",repository:"owner/repo",number:3,credential:"$env:GH_TOKEN"},h.options)).toEqual({state:"merged"});
 expect(await runMonitorCheck({kind:"ci",repository:"owner/repo",runId:4},h.options)).toEqual({state:"failure"});
 expect(h.requests.map(item=>item.url)).toEqual(["https://api.github.com/repos/owner/repo/pulls/3","https://api.github.com/repos/owner/repo/actions/runs/4"]);expect(h.requests[0]!.headers.get("authorization")).toBe("Bearer fixture-secret");expect(h.requests[1]!.headers.get("authorization")).toBeNull();
});
it("rejects oversized bodies, invalid hosted results and secret-bearing redirects",async()=>{
 const h=fixture();h.options.fetch=async()=>new Response("x".repeat(65_537));await expect(runMonitorCheck({kind:"http",url:"https://example.invalid"},h.options)).rejects.toThrow(/bound/i);
 h.options.fetch=async()=>Response.json({status:"unknown"});await expect(runMonitorCheck({kind:"ci",repository:"o/r",runId:1},h.options)).rejects.toThrow();
 h.options.fetch=async()=>new Response(null,{status:302,headers:{location:"https://other.invalid/"}});await expect(runMonitorCheck({kind:"pr",repository:"o/r",number:1,credential:"$env:TOKEN"},h.options)).rejects.toThrow();
});
it("uses real audited Egress for a loopback HTTP check and refuses a redirect before the forbidden server",async()=>{
 const {createServer}=await import("node:http"),{Egress}=await import("@mermaide/egress");const h=fixture();let forbidden=0;
 const server=createServer((req,res)=>{if(req.url==="/forbidden"){forbidden++;res.end("private");}else if(req.url==="/redirect"){res.writeHead(302,{location:"/forbidden"});res.end();}else{res.writeHead(503);res.end("local health down");}});
 await new Promise<void>(resolve=>{server.listen(0,"127.0.0.1",resolve);});const address=server.address();if(!address||typeof address==="string")throw Error();
 const egress=new Egress({auditLog:join(h.root,"audit.jsonl"),localOnly:true});
 try{const base=`http://127.0.0.1:${address.port}`;h.options.fetch=(url,init)=>egress.fetch(url,{method:"GET",redirect:"manual",signal:init.signal!,purpose:"test"});h.options.networkAllowed=url=>url.pathname!=="/forbidden";
  expect(await runMonitorCheck({kind:"http",url:base+"/health"},h.options)).toEqual({status:503,text:"local health down"});await expect(runMonitorCheck({kind:"http",url:base+"/redirect"},h.options)).rejects.toThrow();expect(forbidden).toBe(0);expect(readFileSync(join(h.root,"audit.jsonl"),"utf8").trim().split("\n").map(line=>JSON.parse(line) as {status:number}).some(item=>item.status===503)).toBe(true);
 }finally{await egress.close();await new Promise<void>(resolve=>{server.close(()=>resolve());});}
});
