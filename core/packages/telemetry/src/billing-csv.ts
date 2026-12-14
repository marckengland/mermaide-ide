import { BillingSource, ModelRef, type BilledGroup } from "@mermaide/protocol";

/** Bounded RFC 4180 reader. Import treats every cell as data, never a formula or instruction. */
export function parseBillingCsv(text: string): string[][] {
  if (Buffer.byteLength(text, "utf8") > 524288) throw new Error("Billing export exceeds 512 KiB; narrow the export first.");
  const source = text.replace(/^\uFEFF/, ""), rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false, closed = false;
  const field = () => { row.push(cell); cell = ""; closed = false; if (row.length > 100) throw new Error("Billing export has too many columns."); };
  const record = () => { field(); if (row.some(value => value.trim() !== "")) rows.push(row); row = []; if (rows.length > 20001) throw new Error("Billing export has too many rows."); };
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (quoted) {
      if (char === '"') { if (source[i + 1] === '"') { cell += '"'; i++; } else { quoted = false; closed = true; } }
      else cell += char;
    } else if (char === ',') field();
    else if (char === '\r' || char === '\n') { if (char === '\r' && source[i + 1] === '\n') i++; record(); }
    else if (char === '"') { if (cell !== "" || closed) throw new Error("Malformed quoted billing field."); quoted = true; }
    else { if (closed) throw new Error("Unexpected text after a quoted billing field."); cell += char; }
    if (cell.length > 8192) throw new Error("Billing field exceeds bounds.");
  }
  if (quoted) throw new Error("Unterminated quoted billing field.");
  if (cell !== "" || row.length || closed) record();
  if (!rows.length || !rows[0]!.length) throw new Error("Billing export is empty.");
  const headers = rows[0]!.map(value => value.trim());
  if (headers.some(value => !value) || new Set(headers).size !== headers.length) throw new Error("Billing headers are empty or ambiguous duplicates.");
  rows[0] = headers;
  if (rows.slice(1).some(row => row.length !== headers.length)) throw new Error("Billing rows have inconsistent column counts.");
  return rows;
}
export function billingDay(value: string): string {
  const text = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) { const date = new Date(text + "T00:00:00Z"); if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== text) throw new Error("Invalid billing date."); return text; }
  let date: Date;
  if (/^\d{10}(?:\d{3})?$/.test(text)) date = new Date(Number(text) * (text.length === 10 ? 1000 : 1));
  else {
    if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?$/.test(text)) throw new Error("Use UTC dates, ISO timestamps or Unix billing timestamps.");
    billingDay(text.slice(0, 10));
    const normalized = text.replace(" ", "T"); date = new Date(normalized + (/(Z|[+-]\d{2}:?\d{2})$/.test(normalized) ? "" : "Z"));
  }
  if (!Number.isFinite(date.getTime())) throw new Error("Invalid billing timestamp.");
  return date.toISOString().slice(0, 10);
}
export function billingNanos(value: string): bigint {
  const text = value.trim().replace(/^\$/, "");
  if (!/^-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,9})?$/.test(text)) throw new Error("Billing cost must be a finite decimal USD amount, with at most nine decimal places.");
  const clean = text.replaceAll(",", ""), negative = clean.startsWith("-"), [whole, fraction = ""] = clean.replace(/^-/, "").split(".");
  const nanos = (BigInt(whole!) * 1_000_000_000n + BigInt(fraction.padEnd(9, "0"))) * (negative ? -1n : 1n);
  if (nanos > 1_000_000_000_000_000n || nanos < -1_000_000_000_000_000n) throw new Error("Billing cost exceeds the supported range.");
  return nanos;
}
export function readBillingRows(raw: BillingSource): { granularity: "day" | "period"; rows: BilledGroup[]; records: number } {
  const source = BillingSource.parse(raw), from = billingDay(source.from), to = billingDay(source.to);
  if (from >= to) throw new Error("Billing period end must follow its inclusive start.");
  const [headers, ...records] = parseBillingCsv(source.csv);
  if (!records.length) throw new Error("Billing export has no cost rows.");
  const index = (name: string | null) => { if (name === null) return -1; const found = headers!.indexOf(name); if (found < 0) throw new Error("A selected billing column is missing."); return found; };
  const columns = { date: index(source.columns.date), model: index(source.columns.model), cost: index(source.columns.cost), currency: index(source.columns.currency) };
  const groups = new Map<string, { day: string | null; model: string | null; nanos: bigint }>();
  for (const row of records) {
    const day = columns.date < 0 ? null : billingDay(row[columns.date]!);
    if (day !== null && (day < from || day >= to)) throw new Error("Billing row falls outside the confirmed period.");
    if (columns.currency >= 0 && row[columns.currency]!.trim().toUpperCase() !== "USD") throw new Error("Only USD reconciliation is supported; currencies are never converted or mixed.");
    const label = columns.model < 0 ? "" : row[columns.model]!.trim();
    const model = label === "" ? null : Object.hasOwn(source.modelMap ?? {}, label) ? source.modelMap![label]! : ModelRef.parse(label.startsWith(source.provider + "/") ? label : source.provider + "/" + label);
    if (model !== null && !model.startsWith(source.provider + "/")) throw new Error("Billing model belongs to another provider.");
    const key = JSON.stringify([day, model]), existing = groups.get(key), nanos = (existing?.nanos ?? 0n) + billingNanos(row[columns.cost]!);
    if (nanos > 1_000_000_000_000_000n || nanos < -1_000_000_000_000_000n) throw new Error("Billing total exceeds bounds.");
    groups.set(key, { day, model, nanos });
  }
  const totals = new Set([...groups.values()].filter(group => group.model === null).map(group => group.day));
  if ([...groups.values()].some(group => group.model !== null && totals.has(group.day))) throw new Error("Aggregate and model billing rows overlap; import one level of detail.");
  if (groups.size > 1000) throw new Error("Billing comparison exceeds 1,000 groups; narrow the export.");
  return { granularity: columns.date < 0 ? "period" : "day", rows: [...groups.values()].sort((a, b) => (a.day ?? "").localeCompare(b.day ?? "") || (a.model ?? "").localeCompare(b.model ?? "")).map(({ day, model, nanos }) => ({ day, model, billedUsd: Number(nanos) / 1_000_000_000 })), records: records.length };
}
