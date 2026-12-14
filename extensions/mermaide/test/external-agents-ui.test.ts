import { afterEach, expect, it, vi } from 'vitest';
import type { CoreCall } from '../src/chat/store.ts';
const ui = vi.hoisted(() => ({ commands: new Map<string, () => Promise<void>>(), picks: [] as number[], inputs: [] as string[], warning: vi.fn(), error: vi.fn() }));
vi.mock('vscode', () => ({
  commands: { registerCommand: (id: string, run: () => Promise<void>) => { ui.commands.set(id, run); return { dispose: () => ui.commands.delete(id) }; } },
  l10n: { t: (text: string, ...args: unknown[]) => text.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])) },
  window: { showQuickPick: async (items: unknown[]) => items[ui.picks.shift() ?? -1], showInputBox: async () => ui.inputs.shift(), showWarningMessage: ui.warning, showErrorMessage: ui.error },
}));
import { registerExternalAgents } from '../src/external-agents.ts';
afterEach(() => { ui.commands.clear(); ui.picks.length = 0; ui.inputs.length = 0; vi.clearAllMocks(); });
const entry = { id: 'fake', name: 'Fake', command: '/local/fake', args: [], hosts: [], source: 'custom', fingerprint: 'a'.repeat(64), installed: true };
it('starts the selected installed agent in the ordinary supervised chat session', async () => {
  const calls: unknown[] = [], opened: string[] = [];
  const call: CoreCall = async (route, request) => { calls.push([route, request]); return { ok: true, value: route === 'listExternalAgents' ? { public: false, agents: [entry] } : { id: 'ses_' + 'a'.repeat(26), title: 'External: Fake', titleSource: 'user', type: 'vibe', mode: 'supervised', status: 'idle', pinned: false, model: 'external/fake', effort: null, agent: 'build', revert: null, parent: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } }; };
  const disposable = registerExternalAgents(call, async id => { opened.push(id); });
  try { ui.picks.push(0); await ui.commands.get('mermaide.externalAgents.open')!(); expect(calls).toContainEqual(['createSession', { body: { title: 'External: Fake', model: 'external/fake', agent: 'build', mode: 'supervised' } }]); expect(opened).toEqual(['ses_' + 'a'.repeat(26)]); }
  finally { disposable.dispose(); }
});
it('does not install or start an agent when the source confirmation is cancelled', async () => {
  const calls: string[] = [];
  const call: CoreCall = async route => { calls.push(route); return { ok: true, value: { public: false, agents: [{ id: 'fake', name: 'Fake', version: '1.0.0', distribution: { npx: { package: 'fake@1.0.0' } }, hosts: [], source: 'curated', fingerprint: 'b'.repeat(64), installed: false }] } }; };
  const disposable = registerExternalAgents(call, async () => { throw new Error('must not open'); });
  try { ui.picks.push(0); ui.warning.mockResolvedValue(undefined); await ui.commands.get('mermaide.externalAgents.open')!(); expect(calls).toEqual(['listExternalAgents']); }
  finally { disposable.dispose(); }
});
