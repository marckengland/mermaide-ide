import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import pino from 'pino';
import { Egress } from '@mermaide/egress';
import { Sandbox, profileFromFloors } from '@mermaide/sandbox';
import { Exclusion, PolicyEngine, Redactor, localGitInfo } from '@mermaide/policy';
import { todoTool, policyToolPolicy } from '@mermaide/engine';
import { Snapshot } from '@mermaide/snapshot';
import { Keychain } from '@mermaide/keychain';
import { createTodoStore } from '@mermaide/storage';
import { harness } from '../../../engine/test/support/scripted.ts';
import { memoryBackend } from '../../../keychain/test/support/memory.ts';
import { coreTools } from '../../src/core-tools.ts';
import { ExternalRuntime, externalEnvironment } from '../../src/external/runtime.ts';

it('never inherits Core credentials or launcher variables', () => {
  expect(externalEnvironment({ PATH: '/bin', HOME: '/home/test', OPENAI_API_KEY: 'fixture-only', MERMAIDE_CORE_TOKEN: 'fixture-only', NODE_OPTIONS: '--require=unsafe', DYLD_INSERT_LIBRARIES: 'unsafe', HTTPS_PROXY: 'unsafe' })).toEqual({ PATH: '/bin', HOME: '/home/test', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' });
});
it('runs a real local ACP peer through Core callbacks, captures direct edits and uses no native model', async () => {
  // The peer is outside the workspace and needs to remain visible with Linux's private /tmp.
  const root = realpathSync.native(mkdtempSync(join(process.platform === 'linux' ? homedir() : tmpdir(), 'mermaide-acp-client-'))), workspace = join(root, 'workspace'), dataDir = join(root, 'data'); mkdirSync(workspace); mkdirSync(dataDir);
  writeFileSync(join(workspace, 'read.txt'), 'visible\n'); writeFileSync(join(workspace, '.mermaideignore'), 'hidden.txt\n'); writeFileSync(join(workspace, 'hidden.txt'), 'hidden-canary');
  writeFileSync(join(dataDir, 'snapshot-secret.txt'), 'internal-canary');
  const peer = join(root, 'peer.mjs');
  writeFileSync(peer, `import {createInterface} from 'node:readline';import {writeFileSync,readFileSync} from 'node:fs';import {join} from 'node:path';
let next=1;const pending=new Map();const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');const rpc=(method,params)=>new Promise((resolve,reject)=>{const id=next++;pending.set(id,{resolve,reject});send({jsonrpc:'2.0',id,method,params});});
createInterface({input:process.stdin}).on('line',async line=>{const m=JSON.parse(line);if(!m.method){const p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.reject(new Error('denied')):p.resolve(m.result);}return;}let result={};try{
if(m.method==='initialize')result={protocolVersion:1,agentCapabilities:{}};
else if(m.method==='session/new')result={sessionId:'remote'};
else if(m.method==='session/prompt'){
send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'remote',update:{sessionUpdate:'plan',entries:[{content:'Read file',status:'completed',priority:'medium'}]}}});const content=await rpc('fs/read_text_file',{sessionId:'remote',path:join(process.cwd(),'read.txt')});if(content.content!=='visible\\n')throw new Error('wrong read');
let denied=false;try{await rpc('fs/read_text_file',{sessionId:'remote',path:join(process.cwd(),'hidden.txt')});}catch{denied=true;}if(!denied)throw new Error('exclusion escaped');
await rpc('fs/write_text_file',{sessionId:'remote',path:join(process.cwd(),'callback.txt'),content:'callback edit\\n'});
let internalDenied=false;try{readFileSync(${process.platform === 'win32' ? JSON.stringify(join(dataDir, 'snapshot-secret.txt')) : 'process.argv[2]'});}catch{internalDenied=true;}if(!internalDenied)throw new Error('Core data escaped');writeFileSync(join(process.cwd(),'direct.txt'),'direct edit\\n');let diskDenied=false;try{readFileSync(join(process.cwd(),'hidden.txt'));}catch{diskDenied=true;}if(!diskDenied)throw new Error('sandbox escaped');
send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'remote',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ACP complete'}}}});result={stopReason:'end_turn'};
}if(m.id!==undefined)send({jsonrpc:'2.0',id:m.id,result});}catch{send({jsonrpc:'2.0',id:m.id,error:{code:-32603,message:'Fake peer check failed'}});}});`);
  const network = new Egress({ auditLog: join(dataDir, 'audit.jsonl'), localOnly: true });
  const sandbox = await Sandbox.detect({ egress: network }); if (process.platform === 'win32') expect(sandbox.status()).toMatchObject({ available: false, reason: 'windows' });
  else expect(sandbox.status().available).toBe(true);
  const exclusion = new Exclusion({ workspace });
  const policy = await PolicyEngine.create({ workspace, userConfigDir: join(root, 'user'), layers: [], git: localGitInfo({ git: 'git' }) });
  const snapshot = new Snapshot({ worktree: workspace, gitdir: join(dataDir, 'snapshot'), git: 'git' });
  const tools = coreTools({ workspace, permissions: policy, sandbox, exclusion, redactor: new Redactor(), keychain: new Keychain({ backend: memoryBackend() }), logger: pino({ enabled: false }), env: {} });
  let runtime: ExternalRuntime | undefined;
  const h = harness({ withTodos: true, mode: 'supervised', model: { stream: (request, signal) => runtime!.model.stream(request, signal) }, tools: tools.tools, toolSource: { tools: () => runtime ? [runtime.model.tool] : [] }, policy: policyToolPolicy(policy), exclusion, checkpoints: { snapshot } });
  runtime = new ExternalRuntime({ workspace, dataDir, directory: join(dataDir, 'external-agents'), network, sandbox, exclusion, policy, profile: hosts => profileFromFloors(policy.floors, { excluded: exclusion.excludedPaths(), ...(hosts ? { network: hosts } : {}) }), engine: () => h.engine, journal: h.store, snapshot, tools: tools.tools, todo: todoTool({ store: createTodoStore(h.db), events: h.engine.events, clock: Date.now }), redact: text => text });
  try {
    const fixtureAgent = await runtime.registry.add({ id: 'fake', name: 'Fake', command: process.execPath, args: process.platform === 'win32' ? [peer] : [peer, join(dataDir, 'snapshot-secret.txt')], hosts: [] });
    await runtime.registry.acceptNotice(fixtureAgent.id, fixtureAgent.fingerprint);
    const session = h.engine.createSession({ model: 'external/fake', mode: 'supervised' }); if (!session.ok) throw new Error(session.error.message);
    const turn = h.engine.turns.submit(session.value.id, { prompt: 'Run fixture', operationKey: 'external-fixture' }); if (!turn.ok) throw new Error(turn.error.message);
    await h.engine.turns.whenIdle();
    if (process.platform === 'win32') {
      expect(existsSync(join(workspace, 'callback.txt'))).toBe(false);
      expect(h.engine.turns.listAttention({ session: session.value.id })).toMatchObject({ ok: true, value: expect.arrayContaining([expect.objectContaining({ kind: 'permission', status: 'pending' })]) });
    }
    // Default writes ask. Answer only this fixture's exact callback through Core.
    for (let count = 0; count < 5; count++) {
      const attention = h.engine.turns.listAttention({ session: session.value.id }); if (!attention.ok) throw new Error(attention.error.message);
      const card = attention.value.find(value => value.status === 'pending' && value.kind === 'permission');
      if (!card) break;
      const answered = await h.engine.turns.answerAttention(card.id, { optionId: 'allow' }); if (!answered.ok) throw new Error(answered.error.message);
      await h.engine.turns.whenIdle();
    }
    const current = h.engine.turns.get(turn.value.id); expect(current.ok && current.value.state).toBe('awaiting_review');
    expect(readFileSync(join(workspace, 'callback.txt'), 'utf8')).toBe('callback edit\n'); expect(readFileSync(join(workspace, 'direct.txt'), 'utf8')).toBe('direct edit\n');
    expect(h.engine.turns.editedFiles(turn.value.id)).toEqual(expect.arrayContaining(['callback.txt', 'direct.txt']));
    expect(JSON.stringify(h.store.history(session.value.id))).not.toContain('hidden-canary');
    expect(h.engine.getTodos(session.value.id)).toMatchObject({ ok: true, value: { items: [{ content: 'Read file', status: 'completed' }] } });
    const rejected = await h.engine.changes!.rejectAll(session.value.id, turn.value.id); expect(rejected.ok).toBe(true);
    expect(existsSync(join(workspace, 'callback.txt'))).toBe(false); expect(existsSync(join(workspace, 'direct.txt'))).toBe(false);
    expect(readFileSync(join(workspace, 'read.txt'), 'utf8')).toBe('visible\n');
  } finally { await runtime.close(); await h.engine.close(); await tools.close(); h.db.close(); await network.close(); rmSync(root, { recursive: true, force: true }); }
}, 30_000);
