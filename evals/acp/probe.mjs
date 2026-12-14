import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import { Sandbox, profileFromFloors } from '@mermaide/sandbox';
import { floorContext } from '@mermaide/policy';
import { spawnOwnedAgent } from '../../core/packages/cli/src/external/guardian.ts';

const safeId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value);
const bounded = source => { let bytes = 0; return source.pipeThrough(new TransformStream({ transform(chunk, controller) { for (const byte of chunk) { bytes = byte === 10 ? 0 : bytes + 1; if (bytes > 4_194_304) throw new Error('ACP response exceeds bounds.'); } controller.enqueue(chunk); } })); };
async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise(resolve => child.once('close', resolve));
  // EOF asks the trusted guardian to kill its group; also allow already-exited children to be reaped.
  child.stdin.end();
  let grace; try { await Promise.race([closed, new Promise(resolve => { grace = setTimeout(resolve, 100); })]); } finally { clearTimeout(grace); }
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  let timer; try { await Promise.race([closed, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('ACP probe cleanup could not be confirmed.')), 5000); })]); } finally { clearTimeout(timer); }
}

/** Protocol handshake only. No authenticate request, model prompt, callback execution or real profile. */
export async function probeAgent(agent, { timeoutMs = 20_000 } = {}) {
  if (!safeId(agent?.id) || typeof agent.command !== 'string' || !agent.command || !Array.isArray(agent.args) || agent.args.some(arg => typeof arg !== 'string' || arg.includes('\0')) || agent.localIPC !== undefined && typeof agent.localIPC !== 'boolean') throw new Error('Invalid ACP conformance input.');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mermaide-acp-probe-'))), workspace = join(root, 'workspace'), home = join(root, 'home');
  let wrapped, child, timer, phase = 'sandbox', timedOut = false;
  try {
    await mkdir(workspace); await mkdir(home);
    const sandbox = await Sandbox.detect(); if (!sandbox.status().available) throw new Error('ACP conformance needs an available OS sandbox.');
    const floors = floorContext({ workspace, tempDirs: [root], git: { defaultBranches: () => ['main'], currentBranch: () => 'conformance' } });
    const base = profileFromFloors(floors, { network: [], toolCaches: false });
    const profile = { ...base, localIPC: agent.localIPC === true, denyRead: { ...base.denyRead, paths: [...base.denyRead.paths, await realpath(homedir())] } };
    wrapped = await sandbox.wrap({ file: agent.command, args: agent.args, cwd: workspace, env: { PATH: '/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'), TMPDIR: root, NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' } }, profile, { label: `acp-conformance:${agent.id}` });
    if (!wrapped.sandboxed) throw new Error('ACP conformance requires an enforced sandbox.');
    child = spawnOwnedAgent(wrapped); child.stderr.resume();
    const deny = async () => { throw new RequestError(-32601, 'Conformance probes do not execute callbacks.'); };
    const connection = new ClientSideConnection(() => ({ sessionUpdate: async () => {}, requestPermission: deny, readTextFile: deny, writeTextFile: deny, createTerminal: deny, terminalOutput: deny, releaseTerminal: deny, waitForTerminalExit: deny, killTerminal: deny }), ndJsonStream(Writable.toWeb(child.stdin), bounded(Readable.toWeb(child.stdout))));
    const operation = (async () => {
      phase = 'initialize';
      const initialized = await connection.initialize({ protocolVersion: PROTOCOL_VERSION, clientInfo: { name: 'mermaide-conformance', version: '0.0.0' }, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true } });
      if (initialized.protocolVersion !== PROTOCOL_VERSION) throw new Error('ACP protocol mismatch.');
      let session = 'created';
      phase = 'new_session';
      try { await connection.newSession({ cwd: workspace, mcpServers: [] }); }
      catch (error) { if (error instanceof RequestError && error.code === -32000) session = 'auth_required'; else throw error; }
      return { id: agent.id, version: typeof agent.version === 'string' ? agent.version.slice(0, 100) : 'unspecified', status: 'passed', protocolVersion: initialized.protocolVersion, session, authMethods: initialized.authMethods?.length ?? 0, capabilities: ['loadSession', 'promptCapabilities', 'mcpCapabilities', 'sessionCapabilities', 'auth'].filter(key => initialized.agentCapabilities?.[key] !== undefined), modelPrompts: 0, network: agent.localIPC ? 'local-machine' : 'denied' };
    })();
    return await Promise.race([operation, new Promise((_, reject) => { timer = setTimeout(() => { timedOut = true; reject(new Error('ACP handshake timed out.')); }, timeoutMs); })]);
  } catch (error) { throw Object.assign(new Error(`ACP conformance failed for ${agent.id}; no vendor error body was retained.`), { phase, failureCode: timedOut ? 'timeout' : error instanceof RequestError ? error.code : 'transport' }); }
  finally { clearTimeout(timer); try { await stop(child); } catch (error) { throw Object.assign(new Error('ACP probe cleanup could not be confirmed.'), { phase: 'cleanup', failureCode: error.code ?? 'cleanup', probePid: child?.pid }); } finally { await wrapped?.release(); await rm(root, { recursive: true, force: true }); } }
}
