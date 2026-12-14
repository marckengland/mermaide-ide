/** 95% two-sided Wilson score lower endpoint; no continuity correction. */
export function wilsonLowerBound(agreements: number, samples: number): number {
  if (!Number.isSafeInteger(agreements) || !Number.isSafeInteger(samples) || agreements < 0 || samples < 0 || agreements > samples) throw new RangeError("Invalid agreement counts.");
  if (samples === 0) return 0;
  const z = 1.959963984540054, z2 = z * z, p = agreements / samples;
  return Math.max(0, (p + z2 / (2 * samples) - z * Math.sqrt(p * (1 - p) / samples + z2 / (4 * samples * samples))) / (1 + z2 / samples));
}

export function scorecardTrusted(counts: { readonly agreements: number; readonly samples: number }, settings: { readonly minimumSamples?: number; readonly minimumAgreement?: number } = {}): boolean {
  const minimumSamples = Math.max(20, settings.minimumSamples ?? 20), minimumAgreement = Math.max(0.85, settings.minimumAgreement ?? 0.85);
  return counts.samples >= minimumSamples && wilsonLowerBound(counts.agreements, counts.samples) >= minimumAgreement;
}

export function routingTaskClass(input: { readonly role: string; readonly workflow: "task" | "bugfix" | "vibe" | "subagent"; readonly files: readonly string[] }): string {
  const files = new Set(input.files).size, size = files === 1 ? "S" : files > 5 ? "L" : "M";
  return `${input.role}:${input.workflow}:${size}`;
}
