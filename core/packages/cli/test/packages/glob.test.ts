import { expect, it } from "vitest";
import { packageGlob } from "../../src/packages/glob.ts";
import { validateManifest } from "../../src/packages/manifest.ts";
const manifest=(files:string[])=>({name:"fixture",publisher:"acme",version:"1.0.0",type:"skill",license:"Apache-2.0",engines:{mermaide:">=1.0.0"},capabilities:{},files});
it("rejects expansion syntax before matching untrusted package declarations",()=>{for(const pattern of ["{a,b}".repeat(20),"skills/[ab]/*.md","skills/+(foo)/*.md"])expect(()=>validateManifest(manifest([pattern]))).toThrow();});
it.each([["SKILL.md","*.md",true],["skills/x/SKILL.md","skills/**/SKILL.md",true],["skills/SKILL.md","skills/**/SKILL.md",true],["skills/x/note.md","skills/?.md",false],["a.md","?.md",true],[".env","*",false],["dir/.hidden/a.md","**/*.md",false],[".public/a.md",".public/*.md",true]])("matches the bounded v1 subset: %s / %s",(path,pattern,expected)=>expect(packageGlob(path as string,pattern as string,{remaining:100000})).toBe(expected));
it("stops adversarial wildcard work at the caller's total budget",()=>expect(()=>packageGlob("a".repeat(200)+"b","*a".repeat(100)+"c",{remaining:20})).toThrow(/budget|complex/i));
