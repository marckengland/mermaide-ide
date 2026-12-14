import { afterEach, expect, it } from "vitest";
import { openAccountStore } from "../src/account-observations.ts";
import { parseRateWindows } from "../src/provider-accounts.ts";
const releases: (() => void)[] = [];
afterEach(() => releases.splice(0).reverse().forEach(fn => fn()));
const at = Date.parse('2026-11-05T08:00:00Z'), profile = { providerIdentity: 'a'.repeat(64), modelIdentity: 'b'.repeat(64) };
function fixture() { const store = openAccountStore(':memory:'); releases.push(() => store.close()); return store; }
const window = (kind = 'requests') => parseRateWindows({ [`x-ratelimit-limit-${kind}`]: '100', [`x-ratelimit-remaining-${kind}`]: '9', [`x-ratelimit-reset-${kind}`]: '1m' }, at);
it('uses fresh windows only for their observed model and credential/configuration identity', () => {
  const store = fixture(); store.recordRate({ model: 'acme/one', ...profile, observedAt: new Date(at).toISOString(), windows: window() });
  expect(store.low('acme/one', profile, at)).toBe(true);
  expect(store.low('acme/two', profile, at)).toBe(false);
  expect(store.low('acme/one', { ...profile, providerIdentity: 'c'.repeat(64) }, at)).toBe(false);
  expect(store.low('acme/one', { ...profile, modelIdentity: 'c'.repeat(64) }, at)).toBe(false);
  expect(store.low('acme/one', profile, at + 60_000)).toBe(false);
});
it('shares only explicitly project-scoped token windows across models with the same principal', () => {
  const store = fixture(); store.recordRate({ model: 'acme/one', ...profile, observedAt: new Date(at).toISOString(), windows: window('project-tokens') });
  expect(store.low('acme/two', { ...profile, modelIdentity: 'c'.repeat(64) }, at)).toBe(true);
  expect(store.low('acme/two', { ...profile, providerIdentity: 'c'.repeat(64) }, at)).toBe(false);
});
it('does not replace a newer observation with late stale counters', () => {
  const store = fixture(), newer = at + 1000;
  store.recordRate({ model: 'acme/one', ...profile, observedAt: new Date(newer).toISOString(), windows: window().map(value => ({ ...value, observedAt: new Date(newer).toISOString(), remaining: 90 })) });
  store.recordRate({ model: 'acme/one', ...profile, observedAt: new Date(at).toISOString(), windows: window() });
  expect(store.low('acme/one', profile, newer)).toBe(false);
});
