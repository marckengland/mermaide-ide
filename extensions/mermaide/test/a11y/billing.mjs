export async function verifyBilling({browser,themes,check,axe,openUsage}) {
 for(const theme of Object.keys(themes)) {
  const context=await browser.newContext({viewport:{width:1000,height:1000}});
  try {
   let config={revision:0,balances:[],otlp:{enabled:false,endpoint:null,credentialRef:null,intervalSeconds:300}};
   const host=await openUsage(context,theme,(route,request)=>{
    if(route==='getBillingConfiguration')return{ok:true,value:config};
    if(route==='putBillingConfiguration'){config={revision:config.revision+1,balances:request.body.balances,otlp:request.body.otlp};return{ok:true,value:config};}
    if(route==='getBillingAccounts')return{ok:true,value:{accounts:[],rates:[]}};
    if(route==='listBillingImports')return{ok:true,value:{imports:[],truncated:false}};
   });
   const {page}=host;await page.locator('.billing-controls summary').focus();await page.keyboard.press('Enter');await page.getByRole('button',{name:'Save billing settings',exact:true}).waitFor();
   check(await page.getByRole('button',{name:'Export metrics now',exact:true}).isDisabled(),`billing (${theme}) keeps export disabled without consent`);
   await page.getByLabel('OTLP HTTP/JSON endpoint',{exact:true}).fill('https://collector.example/v1/metrics');await page.getByLabel('I approve sending workspace metrics to this collector',{exact:true}).check();await page.getByRole('button',{name:'Save billing settings',exact:true}).focus();await page.keyboard.press('Enter');await page.getByRole('status').filter({hasText:'Billing settings saved'}).waitFor();
   check(host.sent.some(message=>message.type==='core.call'&&message.route==='putBillingConfiguration'&&message.request.body.expectedRevision===0&&message.request.body.otlp.enabled),`billing (${theme}) saves a reviewed destination with the keyboard`);
   for(const width of [1000,360]){await page.setViewportSize({width,height:1000});const violations=await axe(page);check(violations.length===0,`billing (${theme}, ${width}px) has no axe violations${violations.length?': '+violations.join('; '):''}`);}
   check(host.problems.length===0,`billing (${theme}) has no browser or CSP errors`);
  }finally{await context.close();}
 }
}
