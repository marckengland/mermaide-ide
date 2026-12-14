export interface CalibrationSample {
  readonly id: string;
  readonly atMs: number;
  readonly probabilities: Readonly<Record<string, number>>;
  readonly correctLabel: string;
}
export interface TemperatureFit {
  readonly temperature: number;
  readonly sampleCount: number;
  readonly trainCount: number;
  readonly validationCount: number;
  readonly lossBefore: number;
  readonly lossAfter: number;
}

function valid(probabilities: Readonly<Record<string, number>>): boolean {
  const values = Object.values(probabilities);
  return values.length > 0 && values.every(p => Number.isFinite(p) && p >= 0 && p <= 1) && Math.abs(values.reduce((sum, p) => sum + p, 0) - 1) <= 1e-6;
}

/** Softmax(log(p)/T), preserving declared zeroes and the original outcome names. */
export function applyTemperature(probabilities: Readonly<Record<string, number>>, temperature: number): Record<string, number> {
  if (!valid(probabilities) || !Number.isFinite(temperature) || temperature < 0.05 || temperature > 20) throw new Error("Invalid temperature or probability distribution");
  const entries = Object.entries(probabilities), logs = entries.map(([, p]) => p === 0 ? -Infinity : Math.log(p) / temperature);
  const maximum = Math.max(...logs), weights = logs.map(value => Math.exp(value - maximum));
  const sum = weights.reduce((total, value) => total + value, 0);
  return Object.fromEntries(entries.map(([key], index) => [key, weights[index]! / sum]));
}

const loss = (samples: readonly CalibrationSample[], temperature: number) => samples.reduce((sum, sample) => sum - Math.log(Math.max(applyTemperature(sample.probabilities, temperature)[sample.correctLabel]!, 1e-12)), 0) / samples.length;

/** Latest 2,000 distinct labels; oldest 80% fit, newest 20% validate. */
export function fitTemperature(raw: readonly CalibrationSample[]): TemperatureFit | null {
  const samples = [...new Map(raw.map(sample => [sample.id, sample])).values()].sort((a, b) => a.atMs - b.atMs || a.id.localeCompare(b.id)).slice(-2000);
  if (samples.length < 200) return null;
  const keys = JSON.stringify(Object.keys(samples[0]!.probabilities).sort());
  if (samples.some(sample => !valid(sample.probabilities) || !Object.hasOwn(sample.probabilities, sample.correctLabel) || JSON.stringify(Object.keys(sample.probabilities).sort()) !== keys)) return null;
  const split = Math.floor(samples.length * 0.8), training = samples.slice(0, split), validation = samples.slice(split);
  let temperature = 1, best = loss(training, 1);
  for (let i = 0; i <= 80; i++) {
    const candidate = Math.exp(Math.log(0.05) + (Math.log(20) - Math.log(0.05)) * i / 80);
    const bounded = Math.max(0.05, Math.min(20, candidate)), value = loss(training, bounded);
    if (value < best - 1e-12) { best = value; temperature = bounded; }
  }
  const lossBefore = loss(validation, 1), lossAfter = loss(validation, temperature);
  if (!(lossAfter < lossBefore - 1e-9)) return null;
  return { temperature, sampleCount: samples.length, trainCount: training.length, validationCount: validation.length, lossBefore, lossAfter };
}
