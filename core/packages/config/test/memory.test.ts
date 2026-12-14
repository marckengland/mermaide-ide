import {expect,it} from "vitest";
import {checkText,fileKind} from "../src/validate.ts";
const text=(scope="repo",repo:string|null="workspace")=>"---\n"+JSON.stringify({id:"mem_"+"a".repeat(32),scope,repo,kind:"fact",evidence:["User verified this fact."],strength:0.9,updated:"2026-11-06T00:00:00.000Z"})+"\n---\nThe project uses TypeScript.\n";
it("validates published memory front matter without granting source-file approval",()=>{
 const kind=fileKind("memory/mem_"+"a".repeat(32)+".md");expect(kind).toMatchObject({schema:"memory",source:"front-matter",frontMatterRequired:true});if(!kind)throw Error();
 expect(checkText(text(),kind).ok).toBe(true);expect(checkText(text("global",null),kind).ok).toBe(true);expect(checkText(text("global","workspace"),kind).ok).toBe(false);expect(checkText(text().replace('"strength":0.9','"strength":2'),kind).ok).toBe(false);
});
