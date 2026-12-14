import { expect,it } from 'vitest';
import { useBilling,type BillingPort } from '../src/billing.ts';
it('refuses absent or foreign billing services before invoking a port',async()=>{
 let invoked=false;for(const port of [undefined,{workspaceHash:'other'} as BillingPort]){expect(await useBilling(port,'own',()=>{invoked=true;return 'forbidden';})).toMatchObject({ok:false,error:{kind:'unavailable'}});}expect(invoked).toBe(false);
});
