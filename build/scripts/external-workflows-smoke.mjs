import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyWindowsPrivatePath } from '../../core/packages/storage/src/windows-privacy.ts';

// Never log a session, command, credential, path or peer error. Report only
// fixed stage names from the authored fixture if login was never offered.
async function loginFailureStage(call, session) {
  try {
    const { content } = await call('exportSession', { params: { id: session }, query: { format: 'json' } });
    const guardian = content.match(/ACP guardian (?:owner handle|owner mismatch|identity|parent identity|token|profile size|profile|user|folder|environment)(?: \(Windows error \d{1,10}\))?/);
    if (guardian) return guardian[0];
    const known = [
      'ACP canonical path', 'ACP guardian', 'ACP process exit', 'ACP process', 'ACP launch', 'ACP token', 'ACP stdio',
      'ACP private', 'ACP desktop', 'ACP profile', 'ACP job', 'Windows storage requires', 'offline Windows ACP',
      'Windows ACP requires', 'Unsupported Windows ACP', 'External admission', 'External source changed',
      'External command changed', 'External authority', 'External agent exclusion', 'External turn checkpoint',
      'EACCES', 'EPERM', 'ENOENT', 'MODULE_NOT_FOUND', 'timed out', 'acp_execution',
    ];
    return known.find(stage => content.includes(stage)) ?? 'unclassified';
  } catch { return 'export unavailable'; }
}

/** Native Run with, fixed-choice login, supervised review and actual verifier commands against the packaged Core. */
export async function verifyExternalWorkflows({ workbench, workspace, client, node, artifacts, check, waitFor, runCommand, connectWebview, choose, input, modelCalls }) {
  const before = modelCalls(), id = 'packaged-workflow', spec = 'acp-workflow', task = '12.2', file = 'external-task-smoke.txt';
  appendFileSync(join(workspace, '.gitignore'), `\n!/${file}\n`);
  const call = async (route, request) => { const result = await client.call(route, request); if (!result.ok) throw new Error(result.error.message); return result.value; };
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const windows = process.platform === 'win32';
  const executable = windows ? "& '" + node.replaceAll("'", "''") + "'" : quote(node);
  const projectFile = join(workspace, '.mermaide/project.json');
  const baseSha256 = existsSync(projectFile) ? createHash('sha256').update(readFileSync(projectFile)).digest('hex') : null;
  const verify = `if(require('node:fs').readFileSync(${JSON.stringify(file)},'utf8')!=='verified\\n')process.exit(1)`;
  // Windows PowerShell strips embedded double quotes from native arguments.
  const test = windows ? `${executable} -e "if(require('node:fs').readFileSync('${file}','utf8')!=='verified\\n')process.exit(1)"` : `${executable} -e ${quote(verify)}`;
  await call('saveProject', { body: { text: JSON.stringify({ version: 1, build: `${executable} --version`, test }) + '\n', baseSha256 } });
  const folder = join(workspace, '.mermaide/specs', spec); mkdirSync(folder, { recursive: true });
  const documents = { requirements: '# Requirements\n### Requirement 1: Verified value\n1. THE Fixture SHALL retain the verified value.\n', design: '# Design\n## External task (R1.1)\nUse the local peer and review its file.\n', tasks: '# Tasks\n- [ ] 12.2 Packaged external verified workflow\n  - _Requirements: 1.1_\n' };
  for (const [name, text] of Object.entries(documents)) writeFileSync(join(folder, `${name}.md`), text);
  writeFileSync(join(folder, 'spec.json'), JSON.stringify({ version: 1, workflow: 'requirements-first', phase: 'executing', approvals: Object.fromEntries(Object.entries(documents).map(([name, text]) => [name, { at: new Date().toISOString(), sha256: createHash('sha256').update(text).digest('hex') }])) }) + '\n');
  const peer = join(artifacts, 'acp-workflow-peer.mjs');
  writeFileSync(peer, `import{createInterface}from'node:readline';import{writeFileSync}from'node:fs';let auth=false;const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);let result={};if(m.method==='initialize')result={protocolVersion:1,authMethods:[{id:'fixture',name:'Fixture Login'}]};else if(m.method==='session/new'){if(!auth){send({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:'Authentication required'}});return;}result={sessionId:'packaged-workflow'};}else if(m.method==='authenticate'){auth=true;result={_meta:{canary:'PACKAGED_AUTH_CANARY'}};}else if(m.method==='session/prompt'){if(!JSON.stringify(m.params.prompt).includes('Packaged external verified workflow')){send({jsonrpc:'2.0',id:m.id,error:{code:-32602,message:'Missing approved task context'}});return;}writeFileSync(${JSON.stringify(file)},'verified\\n');send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'packaged-workflow',update:{sessionUpdate:'usage_update',used:14,size:1000,cost:{amount:0.03,currency:'USD'}}}});send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'packaged-workflow',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Packaged external task done'}}}});result={stopReason:'end_turn',usage:{totalTokens:14,inputTokens:10,outputTokens:4,cachedReadTokens:0,cachedWriteTokens:0}};}if(m.id!==undefined)send({jsonrpc:'2.0',id:m.id,result});});`);
  if (windows) verifyWindowsPrivatePath(peer, false);
  await runCommand(workbench, 'Mermaide: External ACP Agents'); await choose('Add ACP Agent by Command…');
  await input('ACP Agent ID', id); await input('ACP Executable', node); await input('ACP Arguments', JSON.stringify([peer])); await input('Allowed Agent Hosts', '');
  if (!await waitFor(() => workbench.evaluate('document.querySelector(".quick-input-widget")?.style.display==="none"'), 10000)) throw new Error('External workflow registration did not close.');
  const registered = await waitFor(async () => (await call('listExternalAgents', {})).agents.some(agent => agent.id === id && agent.installed && !agent.problem), 15000);
  if (!registered) throw new Error('External workflow agent was registered but is unavailable for dispatch.');
  await runCommand(workbench, 'Mermaide: Run with External Agent…'); await choose(id, 'Run Task with External Agent'); await choose(spec); await choose('12.2 Packaged external verified workflow');
  const state = () => call('getSpecRun', { params: { id: spec }, query: { root: '.mermaide/specs' } });
  const session = await waitFor(async () => (await state()).current?.sessionId || false, 15000); if (!session) throw new Error('Native external task did not create its session.');
  const chat = await waitFor(() => connectWebview(workbench.port, 'Mermaide Chat'), 15000); if (!chat) throw new Error('Native external task did not open chat.');
  const pending = async () => (await call('listAttention', { query: { session } })).attention.find(card => card.status === 'pending');
  const answer = async (card, label) => {
    const clicked = await waitFor(() => chat.evaluate(`(() => {const card=document.querySelector(${JSON.stringify(`.attention-card[aria-labelledby="attention-${card.id}"]`)});const button=[...(card?.querySelectorAll('button,vscode-button')??[])].find(button=>button.textContent.trim()===${JSON.stringify(label)}&&!button.disabled);if(!button)return false;button.click();return true;})()`), 15000);
    if (!clicked) {
      const observed = await chat.evaluate(`JSON.stringify({ title: document.title, cards: [...document.querySelectorAll('.attention-card')].map(card => ({ heading: card.getAttribute('aria-labelledby'), buttons: [...card.querySelectorAll('button,vscode-button')].map(button => ({ label: button.textContent.trim(), disabled: button.disabled })) })) })`);
      throw new Error('Packaged external task choice unavailable: ' + label + '; observed: ' + observed);
    }
  };
  try {
    check(Boolean(await waitFor(() => chat.evaluate(`document.querySelector('.composer-pickers .picker:nth-child(2) vscode-single-select')?.value===${JSON.stringify('external/' + id)}`), 15000)), 'packaged Run with opens the external task session in shared chat');
    const notice = await waitFor(async () => { const card = await pending(); return card?.summary.includes('subscription') ? card : false; }, 15000); if (!notice) throw new Error('External task notice unavailable.');
    await answer(notice, 'Continue');
    const authentication = await waitFor(async () => { const card = await pending(); return card?.kind === 'question' && card.id !== notice.id && card.options.some(option => option.id === 'method-0') ? card : false; }, 15000);
    if (!authentication) throw new Error('External task authentication choice unavailable.' + (windows ? ' Stage ' + await loginFailureStage(call, session) : ''));
    check(!authentication.allowText && !existsSync(join(workspace, file)), 'packaged external authentication offers fixed choices before any agent prompt');
    await answer(authentication, 'Fixture Login');
    const review = await waitFor(async () => { const card = await pending(); return card?.kind === 'review' ? card : false; }, 30000); if (!review) throw new Error('External task review unavailable.');
    check(!readFileSync(join(folder, 'tasks.md'), 'utf8').includes('- [x] 12.2'), 'packaged external task stays unchecked while its review is pending');
    await answer(review, 'Approve changes');
    const deadline = Date.now() + 60_000, answered = new Set();
    while ((await state()).mode !== null) {
      if (Date.now() > deadline) throw new Error('External task verifier did not finish.');
      const card = await pending();
      if (card?.kind === 'permission' && !answered.has(card.id)) { answered.add(card.id); await answer(card, 'Allow'); }
      else if (card?.kind === 'task') throw new Error('External task verification failed: ' + card.detail.reason);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const receipt = (await call('listTaskReceipts', { params: { id: spec }, query: { root: '.mermaide/specs', task } })).receipts.at(-1);
    check(receipt?.executor === `external:${id}` && receipt.outcome === 'passed' && receipt.verification === 'passed' && receipt.attemptResults.some(attempt => attempt.checks.some(check => check.name === 'test' && check.status === 'passed')), 'packaged external task retains its executor and passes actual Core verification');
    check(readFileSync(join(folder, 'tasks.md'), 'utf8').includes('- [x] 12.2') && readFileSync(join(workspace, file), 'utf8') === 'verified\n', 'packaged external task completes only with the verified retained file');
    const messages = await call('listMessages', { params: { id: session } });
    const exported = await call('exportSession', { params: { id: session }, query: { format: 'json' } });
    check(exported.content.includes('reported by the agent') && !JSON.stringify(messages).includes('PACKAGED_AUTH_CANARY') && !exported.content.includes('PACKAGED_AUTH_CANARY'), 'packaged external usage is labeled and authentication metadata is absent from history');
    check(modelCalls() === before, 'packaged external login, task, review and verification make zero native-provider requests');
  } finally { chat.close(); }
}
