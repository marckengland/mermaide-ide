import * as vscode from 'vscode';
import { AutoRoutingSettings, RoutingReport, type RoutingReport as Report } from '@mermaide/protocol';
import type { CoreCall } from './chat/store.ts';

export function registerRouting(call: CoreCall): vscode.Disposable {
  const t = vscode.l10n.t;
  const request = async (route: 'getRouting' | 'putRouting', body?: Parameters<CoreCall>[1]) => { const result = await call(route, body ?? {}); if (!result.ok) throw new Error(result.error.message); return RoutingReport.parse(result.value); };
  let text = '', revision = 0;
  const handle = (fn: () => Promise<void>) => async () => { try { await fn(); } catch (error) { await vscode.window.showErrorMessage(t('Auto routing: {0}', error instanceof Error ? error.message : String(error))); } };
  return vscode.Disposable.from(
    vscode.workspace.registerTextDocumentContentProvider('mermaide-routing', { provideTextDocumentContent: () => text }),
    vscode.commands.registerCommand('mermaide.routing.scorecard', handle(async () => {
      const report = await request('getRouting'); text = scorecardText(report);
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.parse(`mermaide-routing:/scorecard-${++revision}.txt`)), { preview: true });
    })),
    vscode.commands.registerCommand('mermaide.routing.configure', handle(async () => {
      const report = await request('getRouting'), settings = { ...report.user };
      const fields = [
        { key: 'auto', label: t('Auto Routing'), detail: t('Off by default. May add configured review-role calls to measure agreement.') },
        { key: 'cacheAware', label: t('Cache Awareness'), detail: t('Prefer a matching observed warm cache when it reduces expected cost.') },
        { key: 'reviewSampleRate', label: t('Review Sampling Rate'), detail: t('Fraction from 0 to 1; 0 disables extra review calls.') },
        { key: 'minimumAgreementSamples', label: t('Minimum Completed Samples'), detail: t('At least 20 samples per model and task class.') },
        { key: 'minimumAgreement', label: t('Minimum Agreement Confidence'), detail: t('95% Wilson lower bound; at least 0.85.') },
        { key: 'escalateAfterFailures', label: t('Failures Before Escalation'), detail: t('Positive whole number.') },
        { key: 'maxFilesBeforeEscalate', label: t('Files Before Escalation'), detail: t('Positive whole number.') },
      ] as const;
      const selected = await vscode.window.showQuickPick(fields.map(field => ({ ...field, description: String(settings[field.key]), detail: `${field.detail}\n${t('Effective: {0} · source: {1}', report.effective[field.key], report.sources[field.key] ?? 'user')}` })), { title: t('Configure Auto Routing · User Settings'), matchOnDetail: true });
      if (!selected) return;
      const key = selected.key;
      if (key === 'auto') {
        if (!settings.auto && await vscode.window.showWarningMessage(t('Enable auto routing? Sampling can add paid review-role calls.'), { modal: true, detail: t('The sampling rate is {0}%. Reviews share your configured budgets. Workspace overrides remain separate. Explicit model pins stay in force.', settings.reviewSampleRate * 100) }, t('Enable')) !== t('Enable')) return;
        settings.auto = !settings.auto;
      } else if (key === 'cacheAware') settings.cacheAware = !settings.cacheAware;
      else {
        const value = await vscode.window.showInputBox({ title: selected.label, value: String(settings[key]), prompt: selected.detail, validateInput: value => {
          const number = value.trim() === '' ? NaN : Number(value);
          return AutoRoutingSettings.safeParse({ ...settings, [key]: number }).success ? undefined : t('Enter a number within the stated limits.');
        } });
        if (value === undefined) return;
        settings[key] = value.trim() === '' ? NaN : Number(value);
      }
      await request('putRouting', { body: { revision: report.revision, settings: AutoRoutingSettings.parse(settings) } });
    })),
  );
}
function scorecardText(report: Report): string {
  const t = vscode.l10n.t;
  const lines = [t('Router Scorecard'), '', t('Auto routing: {0}', report.effective.auto ? t('On') : t('Off')), t('Review sampling: {0}%', report.effective.reviewSampleRate * 100), t('Trust requires {0} completed samples and a 95% Wilson lower bound of {1}%.', report.effective.minimumAgreementSamples, report.effective.minimumAgreement * 100), t('Agreement measures a configured reviewer’s judgment. It does not certify correctness or approve changes.'), ''];
  for (const row of report.rows) lines.push(`${row.model} · ${row.taskClass}`, t('Attempts: {0} · verified passes: {1}/{2} · overrides: {3}', row.attempts, row.passes, row.verified, row.overrides), t('Agreement: {0}/{1} · lower bound: {2}% · trusted: {3}', row.agreements, row.samples, (row.lowerBound * 100).toFixed(2), row.trusted ? t('Yes') : t('No')), '');
  if (!report.rows.length) lines.push(t('No measured routing attempts yet.'));
  if (report.truncated) lines.push(t('Showing the first 1,000 model and task-class rows.'));
  return lines.join('\n');
}
