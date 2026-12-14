import { expect, it } from 'vitest';
import { requireApi } from '../src/index.ts';
it('rejects incompatible and incomplete extension exports',()=>{
 expect(()=>requireApi({version:'2.0.0',extensionApi:'2'})).toThrow(/major 1/);
 expect(()=>requireApi({version:'1.0.0',extensionApi:'1'})).toThrow(/Incomplete/);
});
