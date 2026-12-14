import { expect, it, vi } from 'vitest';
const ui = vi.hoisted(() => ({ pick: 0, information: vi.fn(), shown: [] as unknown[] }));
vi.mock('vscode', () => ({ l10n: { t: (message: string) => message }, window: { showQuickPick: async (items: unknown[]) => { ui.shown = items; return items[ui.pick]; }, showInformationMessage: ui.information } }));
import { selectExternalTaskAgent } from '../src/external-agents.ts';
import type { CoreCall } from '../src/chat/store.ts';

it('selects only an installed healthy external agent without starting it or calling a provider', async () => {
  const routes: string[] = []; ui.pick = 0;
  const call: CoreCall = async route => { routes.push(route); return { ok: true, value: { public: false, agents: [
    { id: 'ready', name: 'Ready', command: '/agent', args: [], hosts: [], source: 'custom', fingerprint: 'a'.repeat(64), installed: true },
    { id: 'changed', name: 'Changed', command: '/other', args: [], hosts: [], source: 'custom', fingerprint: 'b'.repeat(64), installed: true, problem: 'Changed receipt' },
  ] } }; };
  expect(await selectExternalTaskAgent(call)).toBe('external/ready'); expect(routes).toEqual(['listExternalAgents']); expect(ui.shown).toHaveLength(1);
});

it('does not dispatch a task when agent selection is cancelled', async () => {
  ui.pick = -1;
  const call: CoreCall = async () => ({ ok: true, value: { public: false, agents: [] } });
  expect(await selectExternalTaskAgent(call)).toBeUndefined();
});
