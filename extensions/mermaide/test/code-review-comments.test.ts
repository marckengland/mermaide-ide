import { expect,it } from "vitest";
import { commentPlan } from "../src/reviews/comments.ts";
it("anchors only confirmed findings in current captured source, never live workspace lines",()=>{
 const finding={id:"f",status:"confirmed" as const,path:"a.ts",side:"after" as const,line:2,severity:"P1" as const,message:"<script>unsafe</script>",suggestion:"Use checked input",reviewers:["p/reviewer"]};
 expect(commentPlan({state:"completed",findings:[finding]},()=>"one\ntwo\n")).toMatchObject([{path:"a.ts",side:"after",line:1,body:"P1: <script>unsafe</script>\n\nUse checked input"}]);
 expect(commentPlan({state:"stale",findings:[finding]},()=>"one\ntwo\n")).toEqual([]);
 expect(commentPlan({state:"completed",findings:[{...finding,status:"unconfirmed"}]},()=>"one\ntwo\n")).toEqual([]);
 expect(commentPlan({state:"completed",findings:[{...finding,line:9}]},()=>"one\ntwo\n")).toEqual([]);
});
