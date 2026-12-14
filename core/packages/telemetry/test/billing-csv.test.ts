import { expect, it } from "vitest";
import { parseBillingCsv, readBillingRows } from "../src/billing-csv.ts";
const base = { format: "anthropic" as const, provider: "acme", scope: "all" as const, from: "2026-11-01", to: "2026-11-03", basis: "billed" as const, columns: { date: "Date", model: "Model", cost: "Cost", currency: "Currency" } };
it("reads quoted RFC 4180 fields, escaped quotes, BOM and CRLF without evaluating cell text", () => {
  expect(parseBillingCsv('\ufeffDate,Model,Cost,Note\r\n2026-11-01,"a,b",1,"say ""hello""\r\n=1+1"\r\n')).toEqual([['Date','Model','Cost','Note'],['2026-11-01','a,b','1','say "hello"\r\n=1+1']]);
});
it.each(["anthropic", "openai", "openrouter"] as const)("normalizes an explicitly mapped %s cost export by UTC day and model", format => {
  expect(readBillingRows({ ...base, format, csv: 'Date,Model,Cost,Currency\n2026-11-01T23:30:00-01:00,fast,1.25,USD\n2026-11-02,fast,-0.25,usd\n' })).toMatchObject({ granularity: "day", rows: [{ day: '2026-11-02', model: 'acme/fast', billedUsd: 1 }] });
});
it("compares a date-less summary only over its explicitly confirmed period", () => {
  expect(readBillingRows({ ...base, columns: { ...base.columns, date: null }, csv: 'Model,Cost,Currency\nfast,2,USD\n' })).toMatchObject({ granularity: 'period', rows: [{ day: null, model: 'acme/fast', billedUsd: 2 }] });
});
it.each([
  'Date,Date,Model,Cost,Currency\n2026-11-01,2026-11-01,fast,1,USD\n',
  'Date,Model,Cost,Currency\n2026-11-01,"unterminated,1,USD\n',
  'Date,Model,Cost,Currency\n2026-11-01,fast,1,EUR\n',
  'Date,Model,Cost,Currency\n2026-02-30,fast,1,USD\n',
  'Date,Model,Cost,Currency\n2026-11-01,fast,NaN,USD\n',
  'Date,Model,Cost,Currency\n2026-11-01,fast,Infinity,USD\n',
  'Date,Model,Cost,Currency\n2026-11-05,fast,1,USD\n',
])("refuses ambiguous or invalid export data without substituting zero: %s", csv => { expect(() => readBillingRows({ ...base, csv })).toThrow(); });
it("rejects overlapping all-model and model rows and preserves unallocated provider totals", () => {
  expect(() => readBillingRows({ ...base, csv: 'Date,Model,Cost,Currency\n2026-11-01,,2,USD\n2026-11-01,fast,1,USD\n' })).toThrow(/overlap|aggregate/i);
  expect(readBillingRows({ ...base, columns: { ...base.columns, model: null }, csv: 'Date,Cost,Currency\n2026-11-01,3,USD\n' }).rows).toEqual([{ day: '2026-11-01', model: null, billedUsd: 3 }]);
});
