import { expect, it } from 'vitest';
import * as sdk from '@agentclientprotocol/sdk';
import { AcpClient } from '../src/client.ts';

function peer() {
  const upstream = new TransformStream(), downstream = new TransformStream();
  let capabilities: unknown, cancelled = false;
  const server = new sdk.AgentSideConnection(client => ({
    initialize: async request => { capabilities = request.clientCapabilities; return { protocolVersion: sdk.PROTOCOL_VERSION, agentCapabilities: {} }; },
    newSession: async () => ({ sessionId: 'remote-session' }),
    authenticate: async () => ({}),
    prompt: async request => {
      await client.sessionUpdate({ sessionId: request.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } } });
      const file = await client.readTextFile({ sessionId: request.sessionId, path: '/work/a' });
      return { stopReason: file.content === 'safe' ? 'end_turn' : 'refusal' };
    },
    cancel: async () => { cancelled = true; },
  }), { readable: upstream.readable, writable: downstream.writable });
  return { stream: { readable: downstream.readable, writable: upstream.writable }, server, capabilities: () => capabilities, cancelled: () => cancelled };
}
it('initializes capabilities before creating a session, streams updates and binds callbacks to a live prompt', async () => {
  const h = peer(), updates: unknown[] = [], calls: unknown[] = [];
  const client = new AcpClient({ stream: h.stream, cwd: '/work', update: update => { updates.push(update); }, callback: async (method, params) => { calls.push([method, params]); return { content: 'safe' }; } });
  await expect(client.prompt([{ type: 'text', text: 'early' }], new AbortController().signal)).rejects.toThrow(/initialize/);
  await client.initialize(); expect(h.capabilities()).toMatchObject({ fs: { readTextFile: true, writeTextFile: true }, terminal: true });
  expect(await client.prompt([{ type: 'text', text: 'go' }], new AbortController().signal)).toMatchObject({ stopReason: 'end_turn' });
  expect(calls).toEqual([['fs/read_text_file', { sessionId: 'remote-session', path: '/work/a' }]]);
  expect(updates).toHaveLength(1);
  await expect(h.server.readTextFile({ sessionId: 'other', path: '/work/a' })).rejects.toThrow();
  await expect(h.server.readTextFile({ sessionId: 'remote-session', path: '/work/a' })).rejects.toThrow();
  client.close();
});
it('invalidates callbacks after close', async () => {
  const h = peer(); let count = 0;
  const client = new AcpClient({ stream: h.stream, cwd: '/work', update: () => {}, callback: async () => { count++; return { content: 'safe' }; } });
  await client.initialize(); client.close();
  await expect(client.prompt([{ type: 'text', text: 'late' }], new AbortController().signal)).rejects.toThrow(/closed/);
  expect(count).toBe(0);
});
it('dispatches every advertised client method and permission request through its callback port', async () => {
  const outgoing = new TransformStream(), incoming = new TransformStream(); const methods: string[] = [];
  new sdk.AgentSideConnection(client => ({
    initialize: async () => ({ protocolVersion: sdk.PROTOCOL_VERSION, agentCapabilities: {} }), newSession: async () => ({ sessionId: 'all-methods' }), authenticate: async () => ({}), cancel: async () => {},
    prompt: async () => {
      const sessionId = 'all-methods';
      await client.writeTextFile({ sessionId, path: '/work/file', content: 'safe' });
      const terminal = await client.createTerminal({ sessionId, command: 'echo', args: ['safe'] });
      await terminal.currentOutput();
      await terminal.waitForExit();
      await terminal.kill();
      await terminal.release();
      await client.requestPermission({ sessionId, toolCall: { toolCallId: 'remote-tool' }, options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }] });
      return { stopReason: 'end_turn' };
    },
  }), { readable: outgoing.readable, writable: incoming.writable });
  const client = new AcpClient({ stream: { readable: incoming.readable, writable: outgoing.writable }, cwd: '/work', update: () => {}, callback: async method => { methods.push(method); return method === 'terminal/create' ? { terminalId: 'owned' } : method === 'terminal/output' ? { output: 'safe', truncated: false } : method === 'terminal/wait_for_exit' ? { exitCode: 0 } : method === 'session/request_permission' ? { outcome: { outcome: 'cancelled' } } : {}; } });
  try { await client.initialize(); await client.prompt([{ type: 'text', text: 'all' }], new AbortController().signal); expect(methods).toEqual(['fs/write_text_file', 'terminal/create', 'terminal/output', 'terminal/wait_for_exit', 'terminal/kill', 'terminal/release', 'session/request_permission']); }
  finally { client.close(); }
});
it('cancels a hung prompt promptly and disposes its process lease exactly once', async () => {
  const outgoing = new TransformStream(), incoming = new TransformStream(); let started!: () => void, finish!: () => void, disposed = 0;
  const ready = new Promise<void>(resolve => { started = resolve; });
  new sdk.AgentSideConnection(() => ({ initialize: async () => ({ protocolVersion: sdk.PROTOCOL_VERSION, agentCapabilities: {} }), newSession: async () => ({ sessionId: 'hung' }), authenticate: async () => ({}), cancel: async () => { finish(); }, prompt: async () => { started(); await new Promise<void>(resolve => { finish = resolve; }); return { stopReason: 'cancelled' }; } }), { readable: outgoing.readable, writable: incoming.writable });
  const client = new AcpClient({ stream: { readable: incoming.readable, writable: outgoing.writable }, cwd: '/work', update: () => {}, callback: async () => ({}), dispose: () => { disposed++; } });
  await client.initialize(); const controller = new AbortController(), prompt = client.prompt([{ type: 'text', text: 'wait' }], controller.signal);
  const rejected = expect(prompt).rejects.toThrow(/cancelled/); await ready; controller.abort(); await rejected; client.close(); expect(disposed).toBe(1);
});
it('does not expose remote error bodies to Core history or logs', async () => {
  const outgoing = new TransformStream(), incoming = new TransformStream();
  new sdk.AgentSideConnection(() => ({ initialize: async () => ({ protocolVersion: sdk.PROTOCOL_VERSION, agentCapabilities: {} }), newSession: async () => ({ sessionId: 'error' }), authenticate: async () => ({}), cancel: async () => {}, prompt: async () => { throw new sdk.RequestError(-32603, 'remote-secret-canary'); } }), { readable: outgoing.readable, writable: incoming.writable });
  const client = new AcpClient({ stream: { readable: incoming.readable, writable: outgoing.writable }, cwd: '/work', update: () => {}, callback: async () => ({}) });
  try { await client.initialize(); const result = await client.prompt([{ type: 'text', text: 'error' }], new AbortController().signal).catch(error => error as Error); expect(String(result)).not.toContain('remote-secret-canary'); expect(String(result)).toContain('External agent prompt failed'); }
  finally { client.close(); }
});
