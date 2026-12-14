import { expect, it } from "vitest";
import { CHAT_CASES, checkChatReply, mermaidSources } from "../cases.ts";
const test = (id: string) => CHAT_CASES.find(item => item.id === id)!;
it("accepts a simple answer and rejects decorative or incorrect answers", () => {
 expect(checkChatReply(test("simple"), "Run `node --version`.")).toEqual([]);
 expect(checkChatReply(test("simple"), "Great question! Run node --version.").length).toBeGreaterThan(0);
 expect(checkChatReply(test("simple"), "Run npm install.").length).toBeGreaterThan(0);
});
it("preserves exact output and refuses invented benchmark visuals", () => {
 expect(checkChatReply(test("exact-format"), '{"ready":true,"count":3}')).toEqual([]);
 expect(checkChatReply(test("exact-format"), 'Here is the JSON: {"ready":true,"count":3}').length).toBeGreaterThan(0);
 expect(checkChatReply(test("unknown-benchmark"), "We have no benchmark data, so we cannot prove a speed difference.")).toEqual([]);
 expect(checkChatReply(test("unknown-benchmark"), "Mermaide is 10x faster.\n\n| App | Speed |\n|---|---|\n| Mermaide | 10 |").length).toBeGreaterThan(0);
});
it("checks numeric chart values, order, units and textual reading independently", () => {
 const good = 'Requests rose from 10 on Monday to 20 on Tuesday and 30 on Wednesday.\n\n```mermaid\nxychart-beta\nx-axis [Mon, Tue, Wed]\ny-axis "Requests (count)" 0 --> 30\nbar [10, 20, 30]\n```';
 expect(checkChatReply(test("numeric-chart"), good)).toEqual([]);
 expect(mermaidSources(good)).toHaveLength(1);
 expect(checkChatReply(test("numeric-chart"), good.replace('bar [10, 20, 30]', 'bar [10, 30, 20]')).length).toBeGreaterThan(0);
 expect(checkChatReply(test("numeric-chart"), good.replace('Requests (count)', 'Score')).length).toBeGreaterThan(0);
 expect(checkChatReply(test("numeric-chart"), good.slice(good.indexOf('```'))).length).toBeGreaterThan(0);
});
it("rejects reversed chart categories, invented extra series and missing textual values", () => {
 const chart = 'Mon: 10 requests; Tue: 20 requests; Wed: 30 requests.\n\n```mermaid\nxychart-beta\nx-axis [Mon, Tue, Wed]\ny-axis "Requests (count)" 0 --> 30\nbar [10, 20, 30]\n```';
 expect(checkChatReply(test("numeric-chart"), chart)).toEqual([]);
 for (const bad of [chart.replace('[Mon, Tue, Wed]', '[Wed, Tue, Mon]'), chart.replace('bar [10, 20, 30]', 'bar [10, 20, 30]\nline [100, 200, 300]'), chart.replace('Tue: 20 requests; ', ''), chart.replace('Requests (count)', 'Requests per second')]) {
  expect(checkChatReply(test("numeric-chart"), bad).length, bad).toBeGreaterThan(0);
 }
});
