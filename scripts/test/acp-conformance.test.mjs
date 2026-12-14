import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { probeAgent } from '../../evals/acp/probe.mjs';

for (const gated of [false, true]) test(`ACP vendor probe uses no prompt or credentials (${gated ? 'auth required' : 'session created'})`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mermaide-acp-probe-test-'));
  const privateRoot = await mkdtemp(join(homedir(), '.mermaide-acp-probe-test-'));
  try {
    const canary = join(privateRoot, 'credential-fixture'); await writeFile(canary, 'PRIVATE_PROBE_CANARY');
    const peer = join(root, 'peer.mjs');
    await writeFile(peer, `import{createInterface}from'node:readline';import{readFileSync}from'node:fs';const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);let result={};if(m.method==='initialize')result={protocolVersion:1,agentCapabilities:{loadSession:true},authMethods:[{id:'login',name:'Own login'}]};else if(m.method==='session/new'){let escaped=false;try{readFileSync(${JSON.stringify(canary)});escaped=true;}catch{}if(escaped||${gated}){send({jsonrpc:'2.0',id:m.id,error:{code:escaped?-32603:-32000,message:'PRIVATE_PROBE_CANARY'}});return;}result={sessionId:'private-session'};}else{send({jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'No prompts or authentication allowed'}});return;}send({jsonrpc:'2.0',id:m.id,result});});`);
    const result = await probeAgent({ id: 'local', version: 'fixture', command: process.execPath, args: [peer] });
    assert.equal(result.status, 'passed'); assert.equal(result.session, gated ? 'auth_required' : 'created'); assert.equal(result.modelPrompts, 0);
    assert.equal(result.network, 'denied'); assert.equal(result.authMethods, 1);
    assert.equal(JSON.stringify(result).includes('PRIVATE_PROBE_CANARY'), false);
  } finally { await rm(root, { recursive: true, force: true }); await rm(privateRoot, { recursive: true, force: true }); }
});

test('ACP vendor probe reports an early process exit without retaining stderr or losing cleanup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mermaide-acp-probe-exit-'));
  try {
    const peer = join(root, 'peer.mjs'); await writeFile(peer, "process.stderr.write('PRIVATE_EXIT_CANARY');process.exit(1);");
    await assert.rejects(probeAgent({ id: 'exit', command: process.execPath, args: [peer] }, { timeoutMs: 1000 }), error => error.phase === 'initialize' && !String(error).includes('PRIVATE_EXIT_CANARY'));
  } finally { await rm(root, { recursive: true, force: true }); }
});
