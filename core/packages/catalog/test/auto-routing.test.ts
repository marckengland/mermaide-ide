import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { CatalogService } from '../src/service.ts';
import { RoleSettings } from '../src/roles.ts';
import type { Egress } from '@mermaide/egress';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const release of cleanup.splice(0)) release(); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'mermaide-routing-config-')), userPath = join(root, 'models.yaml'); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(userPath, '# Retain this comment\nversion: 1\nmodels:\n  test/first: { price: { input: 1, output: 2 } }\nroles:\n  default: [test/first]\n');
  let workspace: unknown = undefined;
  const service = new CatalogService({ bundledPath: undefined, userPath, feed: { url: 'https://catalog.invalid', cacheDir: root, trustedKeys: [] }, egress: { fetch: async () => { throw new Error('No network expected'); } } as unknown as Egress, workspaceSettings: () => workspace });
  return { service, userPath, workspace: (value: unknown) => { workspace = value; } };
}

it('validates explicit sample settings without weakening the accepted trust floors', () => {
  expect(RoleSettings.safeParse({ routing: { auto: true, reviewSampleRate: 0.25, minimumAgreementSamples: 30, minimumAgreement: 0.9 } }).success).toBe(true);
  for (const routing of [{ reviewSampleRate: -0.1 }, { reviewSampleRate: 1.1 }, { minimumAgreementSamples: 19 }, { minimumAgreement: 0.84 }]) expect(RoleSettings.safeParse({ routing }).success).toBe(false);
});

it('saves explicit auto settings only against the inspected source revision, preserving roles and comments', () => {
  const h = fixture(), before = h.service.routingConfig();
  expect(before.user).toMatchObject({ auto: false, reviewSampleRate: 0.1, minimumAgreementSamples: 20, minimumAgreement: 0.85 });
  expect(h.service.setRouting({ ...before.user, auto: true, reviewSampleRate: 0 }, before.revision)).toEqual({ ok: true });
  const text = readFileSync(h.userPath, 'utf8');
  expect(text).toContain('# Retain this comment'); expect(text).toContain('test/first');
  expect(h.service.routingConfig().user).toMatchObject({ auto: true, reviewSampleRate: 0 });
  expect(h.service.setRouting(before.user, before.revision)).toMatchObject({ ok: false });
  expect(readFileSync(h.userPath, 'utf8')).toBe(text);
});

it('keeps reviewed workspace settings separate and immediately reveals their removal', () => {
  const h = fixture(); h.workspace({ routing: { auto: true, reviewSampleRate: 0.2 } });
  const overlaid = h.service.routingConfig();
  expect(overlaid.user.auto).toBe(false); expect(overlaid.effective.auto).toBe(true);
  expect(overlaid.sources.auto).toBe('workspace'); expect(overlaid.sources.cacheAware).toBe('user');
  h.workspace(undefined);
  expect(h.service.routingConfig().effective.auto).toBe(false);
});

it('refuses to rewrite a newer or malformed models file', () => {
  const h = fixture(), settings = h.service.routingConfig().user;
  writeFileSync(h.userPath, 'version: 999\nrouting: { auto: true }\n');
  const revision = h.service.routingConfig().revision;
  expect(h.service.setRouting(settings, revision)).toMatchObject({ ok: false });
  expect(readFileSync(h.userPath, 'utf8')).toBe('version: 999\nrouting: { auto: true }\n');
});
