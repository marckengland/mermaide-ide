import { reviewFixture } from "../review-fixture.ts";
export async function verifyReviews({browser,themes,check,axe,openReviews}) {
 for(const theme of Object.keys(themes)) {
  const context=await browser.newContext({viewport:{width:1100,height:1000}});
  try {
   let settings={revision:0,onStop:false,specTask:false,mode:"code"};
   const canonical=reviewFixture(), [confirmed, candidate]=canonical.findings;
   const repeated={...candidate,id:"3".repeat(64),message:"Same anchor in a second finding"};
   const run={...canonical,findings:[confirmed,candidate,repeated],triage:{order:[repeated.id,confirmed.id,candidate.id],duplicates:[{findingId:repeated.id,duplicateOf:candidate.id}]}};
   const host=await openReviews(context,theme,(route,request)=>{
    if(route==="listCodeReviews")return{ok:true,value:{runs:[run],truncated:false}};
    if(route==="listSessions")return{ok:true,value:{sessions:[]}};
    if(route==="getCodeReviewSettings")return{ok:true,value:settings};
    if(route==="putCodeReviewSettings"){const {expectedRevision,...value}=request.body;settings={...value,revision:expectedRevision+1};return{ok:true,value:settings};}
   });const {page}=host;
   await page.getByText("One confirmed and one unconfirmed finding.",{exact:true}).waitFor();
   check(await page.getByRole("button",{name:"Open native comment",exact:true}).count()===1,`reviews (${theme}) offers native comments only for confirmed findings`);
   await page.getByText('Possible duplicate of "Unconfirmed security candidate"',{exact:true}).waitFor();
   const findings=await page.locator(".review-finding").allTextContents();
   check(findings.length===3 && findings[1].includes(repeated.message) && findings[2].includes(candidate.message),`review triage (${theme}) ranks both unconfirmed findings and labels the duplicate as read-only text`);
   await page.getByLabel("Review after Stop",{exact:true}).check();await page.getByRole("button",{name:"Save review settings",exact:true}).focus();await page.keyboard.press("Enter");
   await page.waitForFunction(()=>!document.querySelector("main")?.getAttribute("aria-busy")||document.querySelector("main")?.getAttribute("aria-busy")==="false");
   check(host.sent.some(message=>message.type==="core.call"&&message.route==="putCodeReviewSettings"&&message.request.body.onStop&&message.request.body.expectedRevision===0),`reviews (${theme}) saves opt-in model calls by keyboard with the reviewed revision`);
   for(const width of [1100,360]){await page.setViewportSize({width,height:1000});const violations=await axe(page);check(violations.length===0,`reviews (${theme}, ${width}px) has no axe violations${violations.length?": "+violations.join("; "):""}`);check(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`reviews (${theme}, ${width}px) has no page overflow`);}
   check(host.problems.length===0,`reviews (${theme}) runs under production CSP without browser errors`);
  }finally{await context.close();}
 }
}
