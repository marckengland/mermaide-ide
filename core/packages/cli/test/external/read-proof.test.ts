import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import pino from 'pino';
import { defaultIds, type ModelRequest, type ToolContext } from '@mermaide/engine';
import { PolicyEngine, Redactor, localGitInfo } from '@mermaide/policy';
import { Sandbox } from '@mermaide/sandbox';
import { Keychain } from '@mermaide/keychain';
import { memoryBackend } from '../../../keychain/test/support/memory.ts';
import { coreTools } from '../../src/core-tools.ts';
import { externalCallbacks } from '../../src/external/callbacks.ts';
it('keeps ACP reads in the native edit proof so a later write cannot overwrite intervening user edits', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mermaide-acp-read-proof-'))), ids = defaultIds(Date.now), file = join(root, 'file.txt'); writeFileSync(file, 'before');
  const policy = await PolicyEngine.create({ workspace: root, userConfigDir: join(root, 'user'), layers: [], git: localGitInfo({ git: 'git' }) });
  const tools = coreTools({ workspace: root, permissions: policy, sandbox: await Sandbox.detect(), redactor: new Redactor(), keychain: new Keychain({ backend: memoryBackend() }), logger: pino({ enabled: false }), env: {} });
  const request: ModelRequest = { sessionId: ids.session(), turnId: ids.turn(), step: 1, messages: [], tools: [] }, context: ToolContext = { sessionId: request.sessionId, turnId: request.turnId, callId: ids.toolCall(), idempotencyKey: 'proof', signal: new AbortController().signal };
  const prepare = externalCallbacks({ workspace: root, admitted: () => true, tools: tools.tools, rememberRead: (session, path, content) => tools.edits.rememberRead(session, path, content), processes: tools.processes });
  try {
    const read = prepare('fs/read_text_file', { path: file }, request); await read.tool.run(read.args, context);
    writeFileSync(file, 'new user content');
    const write = prepare('fs/write_text_file', { path: file, content: 'stale agent rewrite' }, request), result = await write.tool.run(write.args, context);
    expect(result.isError).toBe(true); expect(readFileSync(file, 'utf8')).toBe('new user content');
  } finally { await tools.close(); rmSync(root, { recursive: true, force: true }); }
});
