import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { stopChild } from '../support.ts';
it('kills the external process group when its owning Core disappears', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mermaide-acp-owner-')), agent = join(root, 'agent.mjs'), owner = join(root, 'owner.mjs'), log = join(root, 'alive.txt');
  writeFileSync(agent, `import{appendFileSync}from'node:fs';console.log(process.pid);setInterval(()=>appendFileSync(process.argv[2],'alive\\n'),20);`);
  writeFileSync(owner, `import{spawnOwnedAgent}from${JSON.stringify(pathToFileURL(join(process.cwd(), 'core/packages/cli/src/external/guardian.ts')).href)};const child=spawnOwnedAgent({command:process.execPath,args:${JSON.stringify([agent, log])},cwd:${JSON.stringify(root)},env:{PATH:process.env.PATH??''}});child.stdout.pipe(process.stdout);child.stderr.resume();`);
  const child = spawn(process.execPath, [owner], { env: { ...process.env, MERMAIDE_TEST: '1', MERMAIDE_KEYCHAIN: 'memory' }, stdio: ['pipe', 'pipe', 'pipe'] }); let output = '', pid = 0;
  child.stdout.on('data', bytes => { output += String(bytes); }); child.stderr.resume();
  try {
    await expect.poll(() => Number(output.trim()) || 0).toBeGreaterThan(0); pid = Number(output.trim());
    await expect.poll(() => { try { return readFileSync(log, 'utf8').length; } catch { return 0; } }).toBeGreaterThan(0);
    await stopChild(child);
    await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }, { timeout: 4000 }).toBe(false);
  } finally { await stopChild(child); if (pid) try { process.kill(pid, 'SIGKILL'); } catch {} rmSync(root, { recursive: true, force: true }); }
}, 10_000);
