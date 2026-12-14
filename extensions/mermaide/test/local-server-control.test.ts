import { expect, it, vi } from 'vitest';
const ui = vi.hoisted(() => ({ command: undefined as (() => Promise<void>) | undefined, allow: false, warnings: [] as unknown[][] }));
vi.mock('vscode', () => ({
  commands: { registerCommand: (_name: string, action: () => Promise<void>) => { ui.command = action; return { dispose: () => {} }; } },
  l10n: { t: (message: string, ...args: unknown[]) => message.replace(/\{(\d+)\}/g, (_match, index) => String(args[Number(index)])) },
  window: {
    showQuickPick: async (items: { label: string }[], options: { title: string }) => options.title === 'External ACP Agents' ? items.find(item => item.label === 'Allow Local Agent Servers…') : items[0],
    showWarningMessage: async (...args: unknown[]) => { ui.warnings.push(args); return ui.allow ? 'Allow Local Servers' : undefined; },
    showErrorMessage: vi.fn(),
  },
}));
import { registerExternalAgents } from '../src/external-agents.ts';
import type { CoreCall } from '../src/chat/store.ts';

it.each([false, true])('changes local-server authority only after the disclosed confirmation (%s)', async allow => {
  ui.allow = allow; ui.warnings = []; const writes: unknown[] = [];
  const value = { public: false, agents: [{ id: 'local', name: 'Local agent', command: '/agent', args: [], hosts: [], source: 'custom', fingerprint: 'a'.repeat(64), installed: true, localServers: false }] };
  const call: CoreCall = async (route, input) => { if (route === 'putExternalAgentSettings') writes.push(input); return { ok: true, value }; };
  const disposable = registerExternalAgents(call, async () => { throw new Error('Configuration must not start an agent'); });
  try {
    await ui.command!();
    expect(ui.warnings).toHaveLength(1); expect(JSON.stringify(ui.warnings)).toContain('LAN');
    expect(writes).toEqual(allow ? [{ body: { public: false, agent: { id: 'local', hosts: [], localServers: true } } }] : []);
  } finally { disposable.dispose(); }
});
