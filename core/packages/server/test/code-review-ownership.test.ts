import { expect,it } from "vitest";
import { useCodeReview,type CodeReviewPort } from "../src/code-review.ts";
it("rejects absent and foreign review coordinators before invoking them",async()=>{let invoked=false;for(const port of [undefined,{workspaceHash:"other"} as CodeReviewPort])expect(await useCodeReview(port,"own",()=>{invoked=true;return true;})).toMatchObject({ok:false,error:{kind:"unavailable"}});expect(invoked).toBe(false);});
