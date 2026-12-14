import { afterEach, expect, it, vi } from 'vitest';
import type { CoreCall } from '../src/chat/store.ts';
const ui = vi.hoisted(() => ({ commands: new Map<string, () => Promise<void>>(), picks: [] as number[], inputs: [] as (string | undefined)[], confirm: vi.fn(), error: vi.fn(), show: vi.fn(), providers: new Map<string, { provideTextDocumentContent(): string }>(), documents: [] as string[] }));
vi.mock('vscode', () => ({
  commands: { registerCommand: (id: string, fn: () => Promise<void>) => { ui.commands.set(id, fn); return { dispose() {} }; } },
  Disposable: { from: (...items: { dispose(): void }[]) => ({ dispose: () => items.forEach(item => item.dispose()) }) },
  Uri: { parse: (value: string) => ({ scheme: value.split(':')[0] }) },
  l10n: { t: (message: string, ...args: unknown[]) => message.replace(/\{(\d+)\}/g, (_m, n: string) => String(args[Number(n)])) },
  window: { showQuickPick: async (items: unknown[]) => items[ui.picks.shift()!], showInputBox: async () => ui.inputs.shift(), showWarningMessage: ui.confirm, showErrorMessage: ui.error, showTextDocument: ui.show },
  workspace: { registerTextDocumentContentProvider: (scheme: string, provider: { provideTextDocumentContent(): string }) => { ui.providers.set(scheme, provider); return { dispose() {} }; }, openTextDocument: async (uri: { scheme: string }) => { const text = ui.providers.get(uri.scheme)!.provideTextDocumentContent(); ui.documents.push(text); return { getText: () => text }; } },
}));
import { registerRouting } from '../src/routing.ts';
const settings = { auto: false, cacheAware: true, escalateAfterFailures: 2, maxFilesBeforeEscalate: 5, reviewSampleRate: 0.1, minimumAgreementSamples: 20, minimumAgreement: 0.85 };
const report = { revision: 'a'.repeat(64), user: settings, effective: settings, sources: { auto: 'user' }, rows: [{ model: 'test/cheap', taskClass: 'backend:task:S', attempts: 30, verified: 25, passes: 24, overrides: 1, samples: 22, agreements: 22, lowerBound: 0.8513, trusted: true }], truncated: false };
afterEach(() => { ui.commands.clear(); ui.picks.length = 0; ui.inputs.length = 0; ui.providers.clear(); ui.documents.length = 0; vi.clearAllMocks(); });
function fixture() { const calls: { route: string; input: unknown }[] = []; const call: CoreCall = async (route, input) => { calls.push({ route, input }); return { ok: true, value: report }; }; registerRouting(call); return calls; }
it('shows measured confidence read-only without a settings write or provider call', async () => {
  const calls = fixture(); await ui.commands.get('mermaide.routing.scorecard')!();
  expect(calls.map(value => value.route)).toEqual(['getRouting']); expect(ui.documents[0]).toContain('22/22'); expect(ui.documents[0]).toContain('backend:task:S'); expect(ui.documents[0]).toContain('85.13%');
});
it('requires explicit sampling-cost confirmation before enabling and binds the inspected revision', async () => {
  const calls = fixture(); ui.picks.push(0); ui.confirm.mockResolvedValueOnce('Enable');
  await ui.commands.get('mermaide.routing.configure')!();
  expect(ui.confirm.mock.calls[0]?.[0]).toMatch(/review.*call|call.*review/i);
  expect(calls[1]).toEqual({ route: 'putRouting', input: { body: { revision: report.revision, settings: { ...settings, auto: true } } } });
});
it('preserves settings when any picker or enable confirmation is cancelled', async () => {
  const calls = fixture(); await ui.commands.get('mermaide.routing.configure')!();
  ui.picks.push(0); ui.confirm.mockResolvedValueOnce(undefined); await ui.commands.get('mermaide.routing.configure')!();
  expect(calls.every(value => value.route === 'getRouting')).toBe(true);
});
it('saves a zero sampling rate without weakening confidence limits', async () => {
  const calls = fixture(); ui.picks.push(2); ui.inputs.push('0'); await ui.commands.get('mermaide.routing.configure')!();
  expect(calls[1]?.input).toEqual({ body: { revision: report.revision, settings: { ...settings, reviewSampleRate: 0 } } });
});
