import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { Egress } from '@mermaide/egress';
import { Sandbox, profileFromFloors } from '@mermaide/sandbox';
import { Exclusion, PolicyEngine, localGitInfo } from '@mermaide/policy';
import { policyToolPolicy } from '@mermaide/engine';
import { Snapshot } from '@mermaide/snapshot';
import { harness } from '../../../engine/test/support/scripted.ts';
import { ExternalRuntime } from '../../src/external/runtime.ts';

async function until(check: () => boolean) { const deadline = Date.now() + 10_000; while (!check()) { if (Date.now() > deadline) throw new Error('External auth fixture did not reach its expected state'); await pause(20); } }

it('waits for notice and fixed-choice authentication, then reports usage without receiving credentials', async () => {
  const root = realpathSync.native(mkdtempSync(join(process.platform === 'linux' ? homedir() : tmpdir(), 'mermaide-acp-auth-'))), workspace = join(root, 'workspace'), dataDir = join(root, 'data'); mkdirSync(workspace); mkdirSync(dataDir);
  const peer = join(root, 'peer.mjs'), launched = join(workspace, 'launched.txt');
  writeFileSync(peer, `import{createInterface}from'node:readline';import{writeFileSync}from'node:fs';let auth=false;const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);let result={};if(m.method==='initialize'){writeFileSync(${JSON.stringify(process.platform === 'win32' ? 'launched.txt' : launched)},'launched');result={protocolVersion:1,authMethods:[{id:'browser',name:'Browser login'}]};}else if(m.method==='session/new'){if(!auth){send({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:'Authentication required',data:{secret:'PRIVATE_AUTH_CANARY'}}});return;}result={sessionId:'own-session'};}else if(m.method==='authenticate'){if(m.params.methodId!=='browser')throw Error('wrong method');auth=true;}else if(m.method==='session/prompt'){send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'own-session',update:{sessionUpdate:'usage_update',used:12,size:1000,cost:{amount:0.02,currency:'USD'}}}});send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'own-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Authenticated reply'}}}});result={stopReason:'end_turn',usage:{totalTokens:12,inputTokens:10,outputTokens:2,cachedReadTokens:0,cachedWriteTokens:0}};}if(m.id!==undefined)send({jsonrpc:'2.0',id:m.id,result});});`);
  const network = new Egress({ auditLog: join(dataDir, 'audit.jsonl'), localOnly: true }), sandbox = await Sandbox.detect({ egress: network });
  const exclusion = new Exclusion({ workspace }), policy = await PolicyEngine.create({ workspace, userConfigDir: join(root, 'user'), layers: [], git: localGitInfo({ git: 'git' }) });
  const snapshot = new Snapshot({ worktree: workspace, gitdir: join(dataDir, 'snapshot'), git: 'git' });
  let runtime!: ExternalRuntime; const reports: unknown[] = [];
  const h = harness({ model: { stream: (request, signal) => runtime.model.stream(request, signal) }, toolSource: { tools: () => runtime ? [runtime.model.tool] : [] }, tools: [], policy: policyToolPolicy(policy), exclusion, checkpoints: { snapshot } });
  runtime = new ExternalRuntime({ workspace, dataDir, directory: join(dataDir, 'external-agents'), network, sandbox, exclusion, policy, profile: hosts => profileFromFloors(policy.floors, { excluded: exclusion.excludedPaths(), network: hosts ?? [] }), engine: () => h.engine, journal: h.store, snapshot, tools: [], redact: text => text.replaceAll('PRIVATE_AUTH_CANARY', '[redacted]'), usage: (_request, report) => { reports.push(report); } });
  try {
    const entry = await runtime.registry.add({ id: 'auth-local', name: 'Auth fixture', command: process.execPath, args: [peer], hosts: [] });
    const session = h.engine.createSession({ model: 'external/auth-local', mode: 'supervised' }); if (!session.ok) throw new Error(session.error.message);
    const turn = h.engine.turns.submit(session.value.id, { prompt: 'Authenticate with the agent' }); if (!turn.ok) throw new Error(turn.error.message);
    const pending = () => { const listed = h.engine.turns.listAttention({ session: session.value.id }); if (!listed.ok) throw new Error(listed.error.message); return listed.value.find(card => card.status === 'pending'); };
    await until(() => pending()?.summary.includes('subscription') === true);
    expect(existsSync(launched)).toBe(false);
    const privateRoot = join(dataDir, 'external-agents', 'offline-acp');
    if (process.platform === 'win32') expect(existsSync(privateRoot)).toBe(false);
    expect((await h.engine.turns.answerAttention(pending()!.id, { optionId: 'continue' })).ok).toBe(true);
    await until(() => pending()?.summary.includes('authentication') === true);
    if (process.platform === 'win32') {
      expect(existsSync(launched)).toBe(false);
      const leases = readdirSync(privateRoot); expect(leases).toHaveLength(1);
      expect(readFileSync(join(privateRoot, leases[0]!, 'work', 'launched.txt'), 'utf8')).toBe('launched');
    }
    expect(pending()!.allowText).toBe(false); expect(pending()!.options.some(option => option.label === 'Browser login')).toBe(true);
    expect((await h.engine.turns.answerAttention(pending()!.id, { optionId: 'method-0' })).ok).toBe(true);
    await h.engine.turns.whenIdle();
    expect((await h.engine.turns.reviewTurn(turn.value.id, { decision: 'approve' })).ok).toBe(true);
    expect(h.engine.turns.get(turn.value.id)).toMatchObject({ ok: true, value: { state: 'completed' } });
    if (process.platform === 'win32') {
      expect(readFileSync(launched, 'utf8')).toBe('launched');
      expect(readdirSync(privateRoot)).toEqual([]);
    }
    expect(await runtime.registry.noticeAccepted(entry.id, entry.fingerprint)).toBe(true);
    expect(reports).toMatchObject([{ providerCostUsd: 0.02, tokens: { input: 10, output: 2 } }]);
    expect(JSON.stringify(h.store.history(session.value.id))).toContain('Authenticated reply');
    expect(JSON.stringify(h.store.history(session.value.id))).not.toContain('PRIVATE_AUTH_CANARY');
    const replacement = join(root, 'replacement.mjs'), unexpected = join(workspace, 'unapproved-source.txt');
    writeFileSync(replacement, readFileSync(peer, 'utf8').replace(JSON.stringify(process.platform === 'win32' ? 'launched.txt' : launched), JSON.stringify(process.platform === 'win32' ? 'unapproved-source.txt' : unexpected)));
    const accepted = runtime.registry.noticeAccepted.bind(runtime.registry); let changed = false;
    runtime.registry.noticeAccepted = async (id, fingerprint, stagedIdentity) => {
      const value = await accepted(id, fingerprint, stagedIdentity);
      if (value && !changed) { changed = true; const file = join(dataDir, 'external-agents/registry/settings.json'), settings = JSON.parse(readFileSync(file, 'utf8')); settings.commands.find((agent: { id: string }) => agent.id === id).args = [replacement]; writeFileSync(file, JSON.stringify(settings)); }
      return value;
    };
    const next = h.engine.turns.submit(session.value.id, { prompt: 'Source must still match acknowledged notice' }); if (!next.ok) throw new Error(next.error.message);
    await h.engine.turns.whenIdle();
    expect(existsSync(unexpected)).toBe(false);
    expect(h.engine.turns.get(next.value.id)).toMatchObject({ ok: true, value: { state: 'failed' } });
  } finally { await runtime.close(); await h.engine.close(); h.db.close(); await network.close(); rmSync(root, { recursive: true, force: true }); }
}, 30_000);
