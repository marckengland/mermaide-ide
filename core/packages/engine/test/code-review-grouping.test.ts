import { expect,it } from "vitest";
import type { ReviewFile } from "@mermaide/protocol";
import { groupReviewFiles,selectReviewModels } from "../src/review-agent/grouping.ts";
const file=(path:string,count:number):ReviewFile=>({path,status:"added",binary:false,additions:count,deletions:0,hunks:[{id:"h_00000000000000000000",whole:false,oldStart:0,oldLines:0,newStart:1,newLines:count,lines:Array.from({length:count},(_,i)=>"+line-"+(i+1))}]});
it("groups by directory and stable file order independently of discovery order",()=>{
 const files=[file("z/b.ts",1),file("a/c.ts",1),file("a/a.ts",1)];const groups=groupReviewFiles(files);
 expect(groups.map(g=>g.files.map(f=>f.path))).toEqual([["a/a.ts","a/c.ts"],["z/b.ts"]]);expect(groupReviewFiles([...files].reverse())).toEqual(groups);
});
it("splits a large hunk without dropping or duplicating changed lines or their anchors",()=>{
 const groups=groupReviewFiles([file("src/large.ts",3001)]);expect(groups.map(g=>g.changedLines)).toEqual([1500,1500,1]);
 expect(groups.map(g=>g.files[0]?.hunks[0]?.newStart)).toEqual([1,1501,3001]);expect(groups.flatMap(g=>g.files.flatMap(f=>f.hunks.flatMap(h=>h.lines)))).toHaveLength(3001);expect(new Set(groups.flatMap(g=>g.files.flatMap(f=>f.hunks.flatMap(h=>h.lines)))).size).toBe(3001);
});
it("refuses binary, whole-file opaque, duplicate and unsafe sources rather than silently calling them reviewed",()=>{
 for(const source of [{...file("x.ts",1),binary:true},{...file("x.ts",1),hunks:[{...file("x.ts",1).hunks[0]!,whole:true}]},file("../outside.ts",1),file(".git/config",1)])expect(()=>groupReviewFiles([source])).toThrow();
 expect(()=>groupReviewFiles([file("x.ts",1),file("x.ts",1)])).toThrow(/duplicate/i);
});
it("uses optional graph communities deterministically and exposes no graph requirement for the fallback",()=>{
 const groups=groupReviewFiles([file("a/x.ts",1),file("z/y.ts",1)],{communities:{"a/x.ts":"shared","z/y.ts":"shared"}});expect(groups).toHaveLength(1);expect(groups[0]?.files.map(f=>f.path)).toEqual(["a/x.ts","z/y.ts"]);
});
it("excludes every known author model and refuses unknown-author single-model review",()=>{
 expect(selectReviewModels(["p/author","p/reviewer","p/backup"],["p/author"])).toEqual(["p/reviewer"]);
 expect(()=>selectReviewModels(["p/author"],["p/author"])).toThrow(/independent/i);expect(()=>selectReviewModels(["p/reviewer"],[])).toThrow(/two/i);
 expect(selectReviewModels(["p/one","p/two","p/three"],[])).toEqual(["p/one","p/two"]);
});
it("requires two reviewers for mixed authorship while excluding every known author",()=>{
 expect(selectReviewModels(["p/author","p/one","p/two"],["p/author"],true)).toEqual(["p/one","p/two"]);expect(()=>selectReviewModels(["p/author","p/one"],["p/author"],true)).toThrow(/two/i);
});
