import { expect, it } from 'vitest';
import * as sdk from '@agentclientprotocol/sdk';
import { AcpClient } from '../src/client.ts';

function authPeer(methods: sdk.AuthMethod[], fail = false) {
  const up = new TransformStream(), down = new TransformStream();
  const authenticated: string[] = []; let sessions = 0;
  new sdk.AgentSideConnection(() => ({
    initialize: async () => ({ protocolVersion: sdk.PROTOCOL_VERSION, authMethods: methods }),
    newSession: async () => { sessions++; if (!authenticated.length || fail) throw sdk.RequestError.authRequired({ credential: 'PRIVATE_REMOTE_CREDENTIAL' }); return { sessionId: 'authenticated-session' }; },
    authenticate: async request => { authenticated.push(request.methodId); if (fail) throw new Error('PRIVATE_REMOTE_CREDENTIAL'); return {}; },
    prompt: async () => ({ stopReason: 'end_turn' as const }), cancel: async () => {},
  }), { readable: up.readable, writable: down.writable });
  return { stream: { readable: down.readable, writable: up.writable }, authenticated, sessions: () => sessions };
}

it('authenticates only the explicitly selected advertised agent method before retrying session creation', async () => {
  const h = authPeer([{ id: 'browser', name: 'Agent browser login' }, { id: 'other', name: 'Other account' }]);
  const seen: unknown[] = [];
  const client = new AcpClient({ stream: h.stream, cwd: '/work', update: () => {}, callback: async () => ({}), authenticate: async (methods: readonly { id: string; name: string }[]) => { seen.push(methods); return methods[1]!.id; } });
  try {
    await client.initialize();
    expect(h.authenticated).toEqual(['other']); expect(h.sessions()).toBe(2);
    expect(seen).toEqual([[{ id: 'browser', name: 'Agent browser login' }, { id: 'other', name: 'Other account' }]]);
    expect(await client.prompt([{ type: 'text', text: 'go' }], new AbortController().signal)).toMatchObject({ stopReason: 'end_turn' });
  } finally { client.close(); }
});

it.each(['cancel', 'foreign', 'terminal', 'remote-error'])('refuses %s authentication without leaking the remote error or starting a prompt', async mode => {
  const h = authPeer(mode === 'terminal' ? [{ id: 'shell', name: 'Terminal login', type: 'terminal', args: ['--login'], env: { NODE_OPTIONS: 'PRIVATE_REMOTE_CREDENTIAL' } }] : [{ id: 'browser', name: 'Agent login' }], mode === 'remote-error');
  const client = new AcpClient({ stream: h.stream, cwd: '/work', update: () => {}, callback: async () => ({}), authenticate: async () => mode === 'cancel' ? undefined : mode === 'foreign' ? 'unadvertised' : 'browser' });
  try {
    await expect(client.initialize()).rejects.toThrow(/initialization|authentication/i);
    expect(h.authenticated).toEqual(mode === 'remote-error' ? ['browser'] : []);
    await expect(client.prompt([{ type: 'text', text: 'must not run' }], new AbortController().signal)).rejects.toThrow(/closed/);
  } finally { client.close(); }
});

it('cancels a pending authentication choice when the client is closed', async () => {
  const h = authPeer([{ id: 'browser', name: 'Agent login' }]); let chosen!: () => void;
  const choosing = new Promise<void>(resolve => { chosen = resolve; });
  const client = new AcpClient({ stream: h.stream, cwd: '/work', update: () => {}, callback: async () => ({}), authenticate: async () => { chosen(); return new Promise<string>(() => {}); } });
  const initialized = client.initialize(); const rejected = expect(initialized).rejects.toThrow(/initialization|authentication/i);
  await choosing; client.close(); await rejected;
  expect(h.authenticated).toEqual([]);
});
