import { expect, it } from 'vitest';
import { routingTaskClass, scorecardTrusted, wilsonLowerBound } from '../src/routing-scorecard.ts';

it('requires confidence evidence rather than treating twenty perfect reviews as certain quality', () => {
  expect(wilsonLowerBound(20, 20)).toBeCloseTo(0.83887484, 7);
  expect(scorecardTrusted({ agreements: 20, samples: 20 })).toBe(false);
  expect(scorecardTrusted({ agreements: 22, samples: 22 })).toBe(true);
  expect(scorecardTrusted({ agreements: 90, samples: 100 })).toBe(false);
  expect(scorecardTrusted({ agreements: 94, samples: 100 })).toBe(true);
});

it('keeps the accepted trust floors when configuration asks for less evidence', () => {
  expect(scorecardTrusted({ agreements: 19, samples: 19 }, { minimumSamples: 1, minimumAgreement: 0.1 })).toBe(false);
  expect(scorecardTrusted({ agreements: 20, samples: 20 }, { minimumSamples: 1, minimumAgreement: 0.1 })).toBe(false);
  expect(scorecardTrusted({ agreements: 22, samples: 22 }, { minimumSamples: 30, minimumAgreement: 0.85 })).toBe(false);
  expect(scorecardTrusted({ agreements: 22, samples: 22 }, { minimumSamples: 20, minimumAgreement: 0.9 })).toBe(false);
});

it('does not establish trust from missing, fractional or impossible review counts', () => {
  expect(wilsonLowerBound(0, 0)).toBe(0);
  for (const [agreements, samples] of [[1, 0], [-1, 20], [21, 20], [1, 1.5], [NaN, 20], [2, Infinity]]) {
    expect(() => wilsonLowerBound(agreements!, samples!)).toThrow();
  }
});

it('isolates role, workflow and expected-file size classes with conservative unknown size', () => {
  expect(routingTaskClass({ role: 'backend', workflow: 'task', files: ['a.ts'] })).toBe('backend:task:S');
  expect(routingTaskClass({ role: 'backend', workflow: 'bugfix', files: ['a.ts', 'b.ts'] })).toBe('backend:bugfix:M');
  expect(routingTaskClass({ role: 'frontend', workflow: 'task', files: ['a', 'b', 'c', 'd', 'e', 'f'] })).toBe('frontend:task:L');
  expect(routingTaskClass({ role: 'backend', workflow: 'task', files: [] })).toBe('backend:task:M');
  expect(routingTaskClass({ role: 'backend', workflow: 'task', files: ['a.ts', 'a.ts'] })).toBe('backend:task:S');
});
