import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach,expect,it } from 'vitest';
import { openAccountStore } from '../src/account-observations.ts';
const cleanup:(()=>void)[]=[]; afterEach(()=>{for(const f of cleanup.splice(0).reverse())f();});
it('keeps consent off, revisions atomic, configuration workspace-owned and balances identity-bound across restart',()=>{
 const dir=mkdtempSync(join(tmpdir(),'billing-settings-'));cleanup.push(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'telemetry.db'),a=openAccountStore(path),b=openAccountStore(path);cleanup.push(()=>a.close(),()=>b.close());
 const hash='a'.repeat(32), config=a.configuration(hash);expect(config).toMatchObject({revision:0,balances:[],otlp:{enabled:false,endpoint:null}});
 const next=a.configure(hash,{expectedRevision:0,balances:[{provider:'deepseek',adapter:'deepseek',credentialRef:null}],otlp:config.otlp});expect(next.revision).toBe(1);
 expect(()=>b.configure(hash,{expectedRevision:0,balances:[],otlp:config.otlp})).toThrow(/changed|stale/i);expect(b.configuration('b'.repeat(32)).revision).toBe(0);expect(b.configuration(hash)).toEqual(next);
 const value={available:true,balances:[{currency:'USD' as const,available:2}],observedAt:'2026-11-05T00:00:00.000Z',expiresAt:'2026-11-05T00:05:00.000Z'};
 a.recordBalance('deepseek','c'.repeat(64),value);expect(b.balance('deepseek','d'.repeat(64))).toBeNull();expect(b.balance('deepseek','c'.repeat(64))).toEqual(value);
});
