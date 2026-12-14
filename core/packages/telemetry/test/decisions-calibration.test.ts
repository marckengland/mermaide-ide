import { expect, it } from "vitest";
import { applyTemperature, fitTemperature } from "../src/decision-calibration.ts";

const samples = (count: number) => Array.from({ length: count }, (_, index) => ({ id: "sample-" + index, atMs: index, probabilities: { yes: 0.9, no: 0.1 }, correctLabel: index % 2 ? "yes" : "no" }));

it("rescales a complete distribution without inventing mass for zero-probability outcomes", () => {
  const result = applyTemperature({ yes: 0.9, no: 0.1 }, 2);
  expect(result.yes).toBeCloseTo(0.75);
  expect(result.no).toBeCloseTo(0.25);
  expect(applyTemperature({ yes: 1, no: 0 }, 2)).toEqual({ yes: 1, no: 0 });
  expect(() => applyTemperature({ yes: 0.9, no: 0.1 }, 0)).toThrow();
});

it("requires 200 distinct compatible ground-truth labels before fitting", () => {
  expect(fitTemperature(samples(199))).toBeNull();
  expect(fitTemperature(samples(200).map(sample => ({ ...sample, id: "duplicate" })))).toBeNull();
  expect(fitTemperature(samples(200).map((sample, index) => index === 0 ? { ...sample, correctLabel: "not-an-outcome" } : sample))).toBeNull();
});

it("fits training labels only and reports independent held-out improvement", () => {
  const fit = fitTemperature(samples(200));
  expect(fit).not.toBeNull();
  expect(fit).toMatchObject({ sampleCount: 200, trainCount: 160, validationCount: 40 });
  expect(fit!.temperature).toBeGreaterThan(1);
  expect(fit!.lossBefore).toBeCloseTo(1.203972804);
  expect(fit!.lossAfter).toBeLessThan(fit!.lossBefore);
});

it("does not adopt a temperature that worsens held-out loss", () => {
  const data = samples(200).map((sample, index) => index >= 160 ? { ...sample, correctLabel: "yes" } : sample);
  expect(fitTemperature(data)).toBeNull();
});
