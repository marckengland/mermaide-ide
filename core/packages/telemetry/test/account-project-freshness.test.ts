import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { openAccountStore } from '../src/account-observations.ts';
import { parseRateWindows } from '../src/provider-accounts.ts';
it('replaces shared project headroom with the newest observation rather than retaining an older low sample from another model',()=>{
 const dir=mkdtempSync(join(tmpdir(),'project-headroom-')),store=openAccountStore(join(dir,'telemetry.db')),providerIdentity='a'.repeat(64),at=Date.parse('2026-11-05T00:00:00.000Z');
 try{for(const [model,modelIdentity,time,remaining]of [['acme/a','b'.repeat(64),at,1],['acme/b','c'.repeat(64),at+1000,90]] as const){store.recordRate({model,providerIdentity,modelIdentity,observedAt:new Date(time).toISOString(),windows:parseRateWindows({'x-ratelimit-limit-project-tokens':'100','x-ratelimit-remaining-project-tokens':String(remaining),'x-ratelimit-reset-project-tokens':'1m'},time)});}expect(store.low('acme/c',{providerIdentity,modelIdentity:'d'.repeat(64)},at+2000)).toBe(false);expect(store.windows('acme/c',{providerIdentity,modelIdentity:'d'.repeat(64)})).toHaveLength(1);}
 finally{store.close();rmSync(dir,{recursive:true,force:true});}
});
