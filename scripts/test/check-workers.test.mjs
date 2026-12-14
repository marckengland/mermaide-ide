import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FAST_STEPS, configuredFastSteps } from '../check.mjs';

test('a constrained worker setting changes only test scheduling, preserving all checks in order', () => {
  assert.deepEqual(configuredFastSteps({}), FAST_STEPS);
  const steps = configuredFastSteps({ MERMAIDE_CHECK_WORKERS: '3' });
  const core = FAST_STEPS.findIndex(step => step[0] === 'test:core');
  assert.notEqual(core, -1);
  assert.deepEqual(steps[core], ['test:core', '--maxWorkers=3']);
  assert.deepEqual(steps.filter((_, index) => index !== core), FAST_STEPS.filter((_, index) => index !== core));
  assert.deepEqual(configuredFastSteps({ MERMAIDE_CHECK_WORKERS: '1' })[core], ['test:core', '--maxWorkers=1']);
});
test('invalid worker settings fail rather than changing the suite or dropping checks', () => {
  for (const value of ['', '0', '-1', '7', '1.5', '3 --testTimeout=60000']) assert.throws(() => configuredFastSteps({ MERMAIDE_CHECK_WORKERS: value }), /MERMAIDE_CHECK_WORKERS/);
});
