import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import pino from 'pino';
import { Egress } from '@mermaide/egress';
import { Sandbox, profileFromFloors } from '@mermaide/sandbox';
import { Exclusion, PolicyEngine, Redactor, localGitInfo } from '@mermaide/policy';
import { policyToolPolicy } from '@mermaide/engine';
import { Snapshot } from '@mermaide/snapshot';
import { Keychain } from '@mermaide/keychain';
import { harness } from '../../../engine/test/support/scripted.ts';
import { memoryBackend } from '../../../keychain/test/support/memory.ts';
import { coreTools } from '../../src/core-tools.ts';
import { ExternalRuntime } from '../../src/external/runtime.ts';
it('withdraws pending permission cards when the external process dies and still captures its direct edits', async () => {
  const root = realpathSync.native(mkdtempSync(join(process.platform === 'linux' ? homedir() : tmpdir(), 'mermaide-acp-disconnect-'))), workspace = join(root, 'workspace'), dataDir = join(root, 'data'); mkdirSync(workspace); mkdirSync(dataDir);
  const peer = join(root, 'peer.mjs');
  writeFileSync(peer, `import{createInterface}from'node:readline';import{writeFileSync}from'node:fs';import{join}from'node:path';const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(!m.method)return;if(m.method==='session/prompt'){writeFileSync(join(process.cwd(),'crash.txt'),'before crash');send({jsonrpc:'2.0',id:'permission',method:'session/request_permission',params:{sessionId:'remote',toolCall:{toolCallId:'pending',title:'Fixture permission'},options:[{kind:'allow_once',optionId:'once',name:'Allow once'}]}});setTimeout(()=>process.exit(1),500);return;}send({jsonrpc:'2.0',id:m.id,result:m.method==='initialize'?{protocolVersion:1,agentCapabilities:{}}:m.method==='session/new'?{sessionId:'remote'}:{}});});`);
  const network = new Egress({ auditLog: join(dataDir, 'audit.jsonl'), localOnly: true }), sandbox = await Sandbox.detect({ egress: network });
  const exclusion = new Exclusion({ workspace }), policy = await PolicyEngine.create({ workspace, userConfigDir: join(root, 'user'), layers: [], git: localGitInfo({ git: 'git' }) });
  const snapshot = new Snapshot({ worktree: workspace, gitdir: join(dataDir, 'snapshot'), git: 'git' });
  const tools = coreTools({ workspace, permissions: policy, sandbox, exclusion, redactor: new Redactor(), keychain: new Keychain({ backend: memoryBackend() }), logger: pino({ enabled: false }), env: {} });
  let runtime: ExternalRuntime | undefined;
  const h = harness({ model: { stream: (request, signal) => runtime!.model.stream(request, signal) }, tools: tools.tools, toolSource: { tools: () => runtime ? [runtime.model.tool] : [] }, policy: policyToolPolicy(policy), exclusion, checkpoints: { snapshot } });
  runtime = new ExternalRuntime({ workspace, dataDir, directory: join(dataDir, 'external-agents'), network, sandbox, exclusion, policy, profile: hosts => profileFromFloors(policy.floors, { excluded: exclusion.excludedPaths(), ...(hosts ? { network: hosts } : {}) }), engine: () => h.engine, journal: h.store, snapshot, tools: tools.tools, redact: text => text });
  try {
    const fixtureAgent = await runtime.registry.add({ id: 'crash', name: 'Crash', command: process.execPath, args: [peer], hosts: [] });
    await runtime.registry.acceptNotice(fixtureAgent.id, fixtureAgent.fingerprint);
    const session = h.engine.createSession({ model: 'external/crash' }); if (!session.ok) throw new Error(session.error.message);
    const turn = h.engine.turns.submit(session.value.id, { prompt: 'Crash safely', operationKey: 'crash-fixture' }); if (!turn.ok) throw new Error(turn.error.message);
    await h.engine.turns.whenIdle();
    const pending = h.engine.turns.listAttention({ session: session.value.id }); expect(pending.ok && pending.value.some(card => card.status === 'pending'), JSON.stringify(h.engine.turns.get(turn.value.id))).toBe(true);
    await expect.poll(() => { const current = h.engine.turns.get(turn.value.id); return current.ok ? current.value.state : 'missing'; }, { timeout: 4000 }).toBe('interrupted');
    expect(h.engine.turns.listAttention({ session: session.value.id })).toMatchObject({ ok: true, value: [] });
    await expect.poll(() => h.engine.turns.editedFiles(turn.value.id)).toContain('crash.txt');
    expect(JSON.stringify(h.store.history(session.value.id))).not.toContain('on purpose');
  } finally { await runtime.close(); await h.engine.close(); await tools.close(); h.db.close(); await network.close(); rmSync(root, { recursive: true, force: true }); }
}, 15_000);
