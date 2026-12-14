import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { verifyRemoteServer } from '../../build/scripts/remote-server.mjs';

test('remote artifacts refuse mismatched builds, missing runtime/workspace extension and prohibited Copilot payloads', t => {
  const root = mkdtempSync(join(tmpdir(), 'remote-artifact-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const commit = 'a'.repeat(40),buildId='a'.repeat(64);
  for (const path of ['out', 'core', 'extensions/mermaide/dist']) mkdirSync(join(root,path),{recursive:true});
  for (const path of ['node','out/server-main.js','core/mermaide.mjs','core/node','extensions/mermaide/dist/extension.js','ThirdPartyNotices.txt','LICENSE']) writeFileSync(join(root,path),'fixture');
  writeFileSync(join(root,'product.json'),JSON.stringify({applicationName:'mermaide',commit,mermaideRemoteBuild:buildId}));
  assert.equal(verifyRemoteServer(root,commit,buildId),true);
  assert.throws(()=>verifyRemoteServer(root,'b'.repeat(40),buildId),/build/);
  mkdirSync(join(root,'extensions/copilot'));
  assert.throws(()=>verifyRemoteServer(root,commit,buildId),/Copilot/);
  rmSync(join(root,'extensions/copilot'),{recursive:true});
  rmSync(join(root,'core/node'));
  assert.throws(()=>verifyRemoteServer(root,commit,buildId),/runtime|missing/);
});
