import {afterEach,expect,it,vi} from "vitest";
const race=vi.hoisted(()=>({mode:"index" as "index"|"directory",fired:false}));
vi.mock("node:fs",async original=>{
 const fs=await original<typeof import("node:fs")>();
 return {...fs,lstatSync:((file:import("node:fs").PathLike,...args:unknown[])=>{
  const name=String(file).replaceAll("\\","/"),hit=race.mode==="index"?name.endsWith("/memory/index.db"):name.endsWith("/config/memory");
  if(hit&&!race.fired){race.fired=true;if(race.mode==="index")fs.writeFileSync(file,"",{flag:"wx",mode:0o600});else fs.mkdirSync(file,{mode:0o700});throw Object.assign(Error("Another Core created the missing path before this Core published it."),{code:"ENOENT"});}
  return (fs.lstatSync as (...values:unknown[])=>unknown)(file,...args);
 }) as typeof fs.lstatSync};
});
import {mkdtempSync,realpathSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {MemoryStore} from "../../src/memory/store.ts";
const roots:string[]=[],stores:MemoryStore[]=[];afterEach(()=>{for(const store of stores.splice(0))store.close();for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});
it.each(["index","directory"] as const)("opens memory safely when another Core wins %s creation",mode=>{race.mode=mode;race.fired=false;const root=realpathSync(mkdtempSync(join(tmpdir(),"memory-open-race-")));roots.push(root);const options={configDir:join(root,"config"),dataDir:join(root,"data"),repo:"repo-a",hasSecrets:()=>false};const store=new MemoryStore(options);stores.push(store);expect(race.fired).toBe(true);const proposed=store.propose({scope:"repo",kind:"fact",content:"The project uses TypeScript.",evidence:["Verified project configuration."],strength:1});expect(store.get(proposed.id)?.status).toBe("proposed");});
