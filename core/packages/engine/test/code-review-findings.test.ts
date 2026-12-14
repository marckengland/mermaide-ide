import { expect,it } from "vitest";
import { groupReviewFiles } from "../src/review-agent/grouping.ts";
import { reviewFindings,verifyReviewTrace } from "../src/review-agent/findings.ts";
const group=groupReviewFiles([{path:"src/a.ts",status:"modified",binary:false,additions:1,deletions:1,hunks:[{id:"h_00000000000000000000",whole:false,oldStart:1,oldLines:2,newStart:1,newLines:2,lines:[" const input = request.id;","-return safeQuery(input);","+return query(input);"]}]}])[0]!;
const finding={path:"src/a.ts",line:2,side:"after",severity:"P1",category:"security",message:"Input reaches the query without binding."};
it("requires structured group-owned line anchors and refuses hallucinated paths or malformed results",()=>{
 expect(reviewFindings(group,JSON.stringify({summary:"One issue",findings:[finding]})).findings).toHaveLength(1);
 for(const changed of [{...finding,path:"other.ts"},{...finding,line:99},{...finding,side:"before",line:99}])expect(()=>reviewFindings(group,JSON.stringify({summary:"Issue",findings:[changed]}))).toThrow(/anchor|group/i);
 expect(()=>reviewFindings(group,'```json\n{}\n```')).toThrow();expect(()=>reviewFindings(group,JSON.stringify({summary:"ok",findings:[],approve:true}))).toThrow();
});
it("requires independently checked source-to-sink anchors rather than a model's reproduced assertion alone",async()=>{
 const read=async(path:string,side:"before"|"after")=>path==="src/a.ts"&&side==="after"?{content:"const input = request.id;\nreturn query(input);\n",hash:"a".repeat(64)}:undefined;
 const trace=[{path:"src/a.ts",line:1,side:"after",quote:"const input = request.id;",explanation:"Source: request-controlled input."},{path:"src/a.ts",line:2,side:"after",quote:"return query(input);",explanation:"Sink: the query receives that value."}];
 expect((await verifyReviewTrace({reproduced:true,summary:"Flow traced",trace},read)).valid).toBe(true);
 expect((await verifyReviewTrace({reproduced:true,summary:"Trust me",trace:[]},read)).valid).toBe(false);
 expect((await verifyReviewTrace({reproduced:true,summary:"Fake quote",trace:[trace[0]!,{...trace[1]!,quote:"not in source"}]},read)).valid).toBe(false);
 expect((await verifyReviewTrace({reproduced:false,summary:"Not reproduced",trace},read)).valid).toBe(false);
});
