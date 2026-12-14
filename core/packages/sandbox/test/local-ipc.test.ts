import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { floorContext } from '@mermaide/policy';
import { Sandbox, profileFromFloors } from '../src/index.ts';

describe.skipIf(process.platform !== 'darwin')('explicit macOS local agent servers', () => {
  it.each([false, true])('keeps internet and credential restrictions while local IPC is %s', async localIPC => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'mermaide-local-ipc-'))), home = join(root, 'home'); await mkdir(join(home, '.aws'), { recursive: true }); await writeFile(join(home, '.aws/credentials'), 'fixture credential');
    const address = Object.values(networkInterfaces()).flat().find(value => value && !value.internal && value.family === 'IPv4')?.address;
    if (!address) throw new Error('Local IPC isolation check requires a non-loopback IPv4 interface.');
    let contacted = 0; const forbidden = createServer(socket => { contacted++; socket.end(); }); await new Promise<void>(resolve => forbidden.listen(0, address, resolve)); const binding = forbidden.address(); if (!binding || typeof binding === 'string') throw new Error('Fixture listener has no TCP address.');
    const sandbox = await Sandbox.detect(), base = profileFromFloors(floorContext({ workspace: root, home, tempDirs: [root], git: { defaultBranches: () => ['main'], currentBranch: () => 'fixture' } }), { network: [], toolCaches: false });
    const script = `import net from'node:net';import{readFileSync}from'node:fs';let credential=false;try{readFileSync(${JSON.stringify(join(home, '.aws/credentials'))});credential=true;}catch{}const server=net.createServer(socket=>socket.end('ok'));server.on('error',()=>console.log(JSON.stringify({listen:'denied',credential})));server.listen(0,'127.0.0.1',()=>{const port=server.address().port;const own=net.connect(port,'127.0.0.1');let echo='';own.on('data',b=>echo+=b);own.on('end',()=>{const other=net.connect(${binding.port},${JSON.stringify(address)});let denied=false;other.on('error',()=>{denied=true;finish()});other.on('connect',finish);other.setTimeout(500,()=>{other.destroy();finish()});let done=false;function finish(){if(done)return;done=true;other.destroy();const remote=net.connect(9,'192.0.2.1');let externalCode='';remote.on('error',error=>{externalCode=error.code;complete()});remote.on('connect',complete);remote.setTimeout(500,()=>{remote.destroy();complete()});let ended=false;function complete(){if(ended)return;ended=true;remote.destroy();server.close(()=>console.log(JSON.stringify({listen:'allowed',echo,credential,denied,externalCode})));}}});});`;
    let wrapped;
    try {
      wrapped = await sandbox.wrap({ file: process.execPath, args: ['--input-type=module', '-e', script], cwd: root, env: { PATH: process.env.PATH ?? '', HOME: home } }, { ...base, localIPC }, { label: 'local-ipc-fixture' });
      expect(wrapped.sandboxed).toBe(true);
      const { stdout } = await promisify(execFile)(wrapped.command, [...wrapped.args], { cwd: wrapped.cwd, env: wrapped.env, timeout: 5000 });
      const result = JSON.parse(stdout); expect(result).toMatchObject({ listen: localIPC ? 'allowed' : 'denied', credential: false });
      if (localIPC) expect(result).toMatchObject({ echo: 'ok', denied: false, externalCode: 'EPERM' });
      expect(contacted).toBe(localIPC ? 1 : 0);
    } finally { await wrapped?.release(); await new Promise<void>(resolve => forbidden.close(() => resolve())); await rm(root, { recursive: true, force: true }); }
  });
});
