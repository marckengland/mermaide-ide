// Number formatting for usage views, in the UI language.

const locale = (): string | undefined => (typeof document === "undefined" ? undefined : document.documentElement.lang || undefined);

/** USD with enough digits that small per-call costs aren't shown as $0.00. */
export function formatUsd(value: number, options: { readonly lowerBound?: boolean } = {}): string {
  const digits = value === 0 ? 2 : value < 0.01 ? 4 : value < 1 ? 3 : 2;
  const text = new Intl.NumberFormat(locale(), { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
  // Incomplete totals are lower bounds (R15.1): never shown as final.
  return options.lowerBound ? `≥ ${text}` : text;
}

/** Token counts, compact above 10,000 (12.3K, 4.5M). */
export function formatTokens(value: number): string {
  return new Intl.NumberFormat(locale(), value >= 10_000 ? { notation: "compact", maximumFractionDigits: 1 } : {}).format(value);
}

export function formatPercent(value: number | null): string {
  return value === null ? "—" : new Intl.NumberFormat(locale(), { style: "percent", maximumFractionDigits: 0 }).format(value);
}

/** Midnight today in local time, as an ISO string (the start of "today" for usage). */
export function startOfLocalDay(now: Date = new Date(), daysBack = 0): string {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() - daysBack);
  return day.toISOString();
}
/** A file size: bytes, KB, or MB (1 KB = 1024 bytes). */
export function formatBytes(bytes: number): string {
  const format = (value: number, unit: string) => `${new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format(value)} ${unit}`;
  if (bytes < 1024) return format(bytes, "B");
  if (bytes < 1024 * 1024) return format(bytes / 1024, "KB");
  return format(bytes / (1024 * 1024), "MB");
}
