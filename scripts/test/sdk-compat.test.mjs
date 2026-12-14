import { it } from 'node:test';
import assert from 'node:assert/strict';
import { contract, verifyRelease } from '../sdk-compat.mjs';
it('blocks same-major breaking changes and requires an earlier minor warning',()=>{
 const initial={version:'1.0.0',contract:{run:'run(): void;'},deprecations:{}};
 assert.throws(()=>verifyRelease(initial,{version:'1.1.0',contract:{}}),/new major/);
 assert.throws(()=>verifyRelease(initial,{version:'2.0.0',contract:{}}),/minor deprecation/);
 verifyRelease({...initial,version:'1.1.0',deprecations:{run:{since:'1.1.0'}}},{version:'2.0.0',contract:{}});
 assert.throws(()=>verifyRelease(initial,{...initial,contract:{...initial.contract,extra:'extra(): void;'}}),/new version/);
 verifyRelease(initial,{...initial,version:'1.1.0',contract:{...initial.contract,extra:'extra(): void;'}});
});
it('captures interface parameters, callbacks and exported types',()=>{
 const before=contract('export interface API { run(input: string): Promise<void>; } export type ID = string;');
 const after=contract('export interface API { run(input: number): Promise<void>; } export type ID = string;');
 assert.notDeepEqual(before,after);assert.equal(before.ID,after.ID);
});
