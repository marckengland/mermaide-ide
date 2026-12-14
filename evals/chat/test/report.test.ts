import { expect, it } from "vitest";
import { captureReply } from "../report.ts";

it("saves replies and incurred usage before a screenshot failure and omits sensitive errors", async () => {
  const results: Record<string, unknown>[] = [], snapshots: string[] = [];
  const entry = { reply: "Run node --version.", calls: 1, usage: [{ input: 15, output: 5, cost: { usd: 0.001, incomplete: false } }], failures: [] as string[] };
  await captureReply({ results, entry, kind: "prose", persist: () => { snapshots.push(JSON.stringify(results)); }, render: async () => {
    expect(JSON.parse(snapshots[0]!)[0]).toMatchObject({ reply: entry.reply, calls: 1, usage: entry.usage });
    throw new Error("SECRET_CANARY_SCREENSHOT_FAILURE");
  } });
  expect(JSON.parse(snapshots[0]!)[0]).toMatchObject({ reply: entry.reply, calls: 1, usage: entry.usage, status: "pending-render" });
  expect(results[0]).toMatchObject({ reply: entry.reply, calls: 1, usage: entry.usage, status: "failed" });
  expect(entry.failures).toContain("Reply rendering failed. Sensitive error details omitted.");
  expect(JSON.stringify(results)).not.toContain("SECRET_CANARY");
});
