import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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
import type { SessionId } from '@mermaide/protocol';
import { harness } from '../../../engine/test/support/scripted.ts';
import { memoryBackend } from '../../../keychain/test/support/memory.ts';
import { coreTools } from '../../src/core-tools.ts';
import { ExternalRuntime } from '../../src/external/runtime.ts';
it('never replays a launched step-one external turn and recovers its direct edits from the checkpoint', async () => {
  const root = realpathSync.native(mkdtempSync(join(process.platform === 'linux' ? homedir() : tmpdir(), 'mermaide-acp-restart-'))), workspace = join(root, 'workspace'), dataDir = join(root, 'data'); mkdirSync(workspace); mkdirSync(dataDir);
  const gate = join(root, 'release'), peer = join(root, 'peer.mjs'), starts = join(workspace, 'starts.txt');
  writeFileSync(peer, `import{createInterface}from'node:readline';import{appendFileSync,existsSync,statSync}from'node:fs';import{join}from'node:path';const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');createInterface({input:process.stdin}).on('line',async line=>{const m=JSON.parse(line);if(!m.method)return;let result={};if(m.method==='initialize')result={protocolVersion:1,agentCapabilities:{}};else if(m.method==='session/new')result={sessionId:'remote'};else if(m.method==='session/prompt'){appendFileSync(join(process.cwd(),'starts.txt'),'run\\n');await new Promise(resolve=>{const poll=setInterval(()=>{if(${process.platform === 'win32' ? "statSync('starts.txt').mtimeMs===0" : 'existsSync(process.argv[2])'}){clearInterval(poll);resolve();}},10);});send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'remote',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'done'}}}});result={stopReason:'end_turn'};}if(m.id!==undefined)send({jsonrpc:'2.0',id:m.id,result});});`);
  const cleanups: (() => Promise<void> | void)[] = [];
  async function fixture(path: string, sessionId?: SessionId) {
    const network = new Egress({ auditLog: join(dataDir, 'audit.jsonl'), localOnly: true }), sandbox = await Sandbox.detect({ egress: network }), exclusion = new Exclusion({ workspace });
    const policy = await PolicyEngine.create({ workspace, userConfigDir: join(root, 'user'), layers: [], git: localGitInfo({ git: 'git' }) });
    const snapshot = new Snapshot({ worktree: workspace, gitdir: join(dataDir, 'snapshot'), git: 'git' });
    const tools = coreTools({ workspace, permissions: policy, sandbox, exclusion, redactor: new Redactor(), keychain: new Keychain({ backend: memoryBackend() }), logger: pino({ enabled: false }), env: {} });
    let runtime!: ExternalRuntime;
    const h = harness({ path, ...(sessionId ? { sessionId } : {}), model: { stream: (request, signal) => runtime.model.stream(request, signal) }, tools: tools.tools, toolSource: { tools: () => runtime ? [runtime.model.tool] : [] }, policy: policyToolPolicy(policy), exclusion, checkpoints: { snapshot } });
    runtime = new ExternalRuntime({ workspace, dataDir, directory: join(dataDir, 'external-agents'), network, sandbox, exclusion, policy, profile: hosts => profileFromFloors(policy.floors, { excluded: exclusion.excludedPaths(), ...(hosts ? { network: hosts } : {}) }), engine: () => h.engine, journal: h.store, snapshot, tools: tools.tools, edits: tools.edits, redact: text => text });
    let closed = false;
    const close = async () => { if (closed) return; closed = true; await runtime.close(); await h.engine.close(); await tools.close(); h.db.close(); await network.close(); }; cleanups.push(close);
    return { h, runtime, close };
  }
  try {
    const first = await fixture(join(dataDir, 'first.db')); const fixtureAgent = await first.runtime.registry.add({ id: 'restart', name: 'Restart', command: process.execPath, args: process.platform === 'win32' ? [peer] : [peer, gate], hosts: [] });
    await first.runtime.registry.acceptNotice(fixtureAgent.id, fixtureAgent.fingerprint);
    const session = first.h.engine.createSession({ model: 'external/restart' }); if (!session.ok) throw new Error(session.error.message);
    const turn = first.h.engine.turns.submit(session.value.id, { prompt: 'Effect before callback', operationKey: 'restart' }); if (!turn.ok) throw new Error(turn.error.message);
    let marker = starts;
    const privateRoot = join(dataDir, 'external-agents', 'offline-acp');
    await expect.poll(() => {
      if (process.platform === 'win32' && existsSync(privateRoot)) {
        const lease = readdirSync(privateRoot)[0]; if (lease) marker = join(privateRoot, lease, 'work', 'starts.txt');
      }
      return existsSync(marker) ? readFileSync(marker, 'utf8') : '';
    }, { timeout: 10_000 }).toBe('run\n');
    if (process.platform === 'win32') expect(existsSync(starts)).toBe(false);
    expect(first.h.store.getTurn(turn.value.id)).toMatchObject({ state: 'calling_model', step: 1 });
    const saved = join(dataDir, 'crash.db'); await first.h.db.backup(saved);
    if (process.platform === 'win32') utimesSync(marker, new Date(0), new Date(0));
    else writeFileSync(gate, 'continue');
    await first.h.engine.turns.whenIdle(); await first.close();
    const recovered = await fixture(saved, session.value.id); recovered.h.engine.turns.recover(); await recovered.h.engine.turns.whenIdle();
    expect(readFileSync(starts, 'utf8')).toBe('run\n');
    expect(recovered.h.engine.turns.get(turn.value.id)).toMatchObject({ ok: true, value: { state: 'interrupted' } });
    expect(recovered.h.engine.turns.editedFiles(turn.value.id)).toContain('starts.txt');
  } finally { writeFileSync(gate, 'continue'); for (const close of cleanups.reverse()) await close(); rmSync(root, { recursive: true, force: true }); }
}, 20_000);
