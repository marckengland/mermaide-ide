import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Attention, SpecRunState, TaskReceiptList, UsageExport, UsageReport } from '@mermaide/protocol';
import { z } from 'zod';
import { startCore, type Cleanup } from './support/live-core.ts';

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it('runs an external task through the real Core, review and verifier with attributed usage and no native model call', async () => {
  const windows = process.platform === 'win32';
  const peer = `import{createInterface}from'node:readline';import{mkdirSync,writeFileSync}from'node:fs';const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);let result={};if(m.method==='initialize')result={protocolVersion:1};else if(m.method==='session/new')result={sessionId:'external-task'};else if(m.method==='session/prompt'){const text=JSON.stringify(m.params.prompt);if(!text.includes('Write the external value')){send({jsonrpc:'2.0',id:m.id,error:{code:-32602,message:'Task context missing'}});return;}${windows ? "writeFileSync('value.txt'," : "mkdirSync('src',{recursive:true});writeFileSync('src/value.txt',"} '42\\n');send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'external-task',update:{sessionUpdate:'usage_update',used:12,size:1000,cost:{amount:0.04,currency:'USD'}}}});send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'external-task',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'External task value written'}}}});result={stopReason:'end_turn',usage:{totalTokens:12,inputTokens:10,outputTokens:2,cachedReadTokens:0,cachedWriteTokens:0}};}if(m.id!==undefined)send({jsonrpc:'2.0',id:m.id,result});});`;
  const core = await startCore(cleanups, { replies: [], files: {
    'peer.mjs': peer,
    ...(windows ? {
      'scripts/build.cjs': "if (!require('node:fs').statSync('value.txt').isFile()) process.exit(1);",
      'scripts/test.cjs': "if (require('node:fs').readFileSync('value.txt', 'utf8') !== '42\\n') process.exit(1);",
    } : {}),
    'scripts/build.sh': 'test -f src/value.txt\n', 'scripts/test.sh': 'grep -qx 42 src/value.txt\n',
    '.mermaide/permissions.yaml': windows ? "version: 1\nrules:\n  - { kind: shell, pattern: 'node scripts/*', decision: allow }\n" : "version: 1\nrules:\n  - { kind: shell, pattern: 'sh scripts/*', decision: allow }\n",
    '.mermaide/specs/demo/requirements.md': '# Requirements\n', '.mermaide/specs/demo/design.md': '# Design\n',
    '.mermaide/specs/demo/tasks.md': '- [ ] 1. Write the external value\n',
    '.mermaide/specs/demo/spec.json': JSON.stringify({ version: 1, workflow: 'requirements-first', phase: 'executing', approvals: { requirements: null, design: null, tasks: null } }),
  } });
  const project = await core.bridge.call('saveProject', { body: { text: JSON.stringify({ version: 1, build: windows ? 'node scripts/build.cjs' : 'sh scripts/build.sh', test: windows ? 'node scripts/test.cjs' : 'sh scripts/test.sh' }), baseSha256: null } }); expect(project.ok).toBe(true);
  expect((await core.bridge.call('addExternalAgent', { body: { id: 'task-local', name: 'Local task peer', command: process.execPath, args: [join(core.workspace, 'peer.mjs')], hosts: [] } })).ok).toBe(true);
  const started = await core.bridge.call('runSpecTask', { params: { id: 'demo', task: '1' }, query: { root: '.mermaide/specs' }, body: { model: 'external/task-local', maxAttempts: 1 } });
  if (!started.ok) throw new Error(started.error.message);
  const state = async () => { const result = await core.bridge.call('getSpecRun', { params: { id: 'demo' }, query: { root: '.mermaide/specs' } }); if (!result.ok) throw new Error(result.error.message); return SpecRunState.parse(result.value); };
  await expect.poll(async () => (await state()).current?.sessionId, { timeout: 20_000 }).toBeTruthy();
  const session = (await state()).current!.sessionId!;
  const pending = async () => { const result = await core.bridge.call('listAttention', { query: { session } }); if (!result.ok) throw new Error(result.error.message); return z.object({ attention: z.array(Attention) }).parse(result.value).attention.find(card => card.status === 'pending'); };
  await expect.poll(async () => (await pending())?.summary, { timeout: 20_000 }).toContain('subscription');
  expect(core.bodies).toHaveLength(0);
  expect((await core.bridge.call('answerAttention', { params: { id: (await pending())!.id }, body: { optionId: 'continue' } })).ok).toBe(true);
  try {
    await expect.poll(async () => (await pending())?.kind, { timeout: 20_000 }).toBe('review');
  } catch (error) {
    if (windows) {
      const history = await core.bridge.call('exportSession', { params: { id: session }, query: { format: 'json' } });
      if (history.ok) {
        const stage = z.object({ content: z.string() }).parse(history.value).content.match(/ACP guardian (?:owner handle|owner mismatch|identity|parent identity|token|profile size|profile|user|folder|environment)(?: \(Windows error \d{1,10}\))?/);
        if (stage) console.error(stage[0]);
      }
    }
    throw error;
  }
  expect(readFileSync(join(core.workspace, '.mermaide/specs/demo/tasks.md'), 'utf8')).not.toContain('- [x] 1.');
  expect((await core.bridge.call('answerAttention', { params: { id: (await pending())!.id }, body: { optionId: 'approve' } })).ok).toBe(true);
  await expect.poll(async () => (await state()).mode, { timeout: 30_000 }).toBeNull();
  const receipts = await core.bridge.call('listTaskReceipts', { params: { id: 'demo' }, query: { root: '.mermaide/specs', task: '1' } });
  if (!receipts.ok) throw new Error(receipts.error.message);
  expect(TaskReceiptList.parse(receipts.value).receipts[0]).toMatchObject({ executor: 'external:task-local', model: 'external/task-local', outcome: 'passed', verification: 'passed' });
  expect(readFileSync(join(core.workspace, '.mermaide/specs/demo/tasks.md'), 'utf8')).toContain('- [x] 1.');
  const usage = await core.bridge.call('getUsage', { query: { group: 'task', scope: 'workspace' } }); if (!usage.ok) throw new Error(usage.error.message);
  expect(UsageReport.parse(usage.value).rows).toMatchObject([{ providerCost: { providerUsd: 0.04 }, tokens: { input: 10, output: 2 } }]);
  const exported = await core.bridge.call('exportUsage', { query: { scope: 'workspace' } }); if (!exported.ok) throw new Error(exported.error.message);
  expect(UsageExport.parse(exported.value).csv).toContain('agent-reported'); expect(core.bodies).toHaveLength(0);
}, 60_000);
