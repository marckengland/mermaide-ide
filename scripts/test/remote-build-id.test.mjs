import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { remoteBuildId } from '../../build/scripts/remote-build-id.mjs';
test('remote compatibility covers Mermaide production sources and patches independently of the upstream commit', t => {
 const root=mkdtempSync(join(tmpdir(),'remote-build-id-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(const folder of ['build/patches','core/packages/engine/src','extensions/mermaide/src','extensions/mermaide/test'])mkdirSync(join(root,folder),{recursive:true});
 writeFileSync(join(root,'package.json'),'{}');writeFileSync(join(root,'core/packages/engine/src/engine.ts'),'original');
 const first=remoteBuildId(root);assert.match(first,/^[a-f0-9]{64}$/);assert.equal(remoteBuildId(root),first);
 writeFileSync(join(root,'extensions/mermaide/test/fixture.test.ts'),'test only');assert.equal(remoteBuildId(root),first);
 writeFileSync(join(root,'core/packages/engine/src/engine.ts'),'changed');assert.notEqual(remoteBuildId(root),first);
 const second=remoteBuildId(root);writeFileSync(join(root,'build/patches/00-builtin-fixture.patch'),'different behavior');assert.notEqual(remoteBuildId(root),second);
});
