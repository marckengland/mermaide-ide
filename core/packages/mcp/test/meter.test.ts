// Task 4.7 (stage 3): the schema token meter (R6.5). Schema costs use the steering meter's
// estimate over the definitions the model gets; usage comes from the real turn store's stored
// tool calls; suggestions appear only over the threshold, for servers with no recent call.
import { estimateTokens } from "@mermaide/engine";
import { Session, SessionId, TurnId } from "@mermaide/protocol";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { meter, schemaTokens, windowStart, type MeterServer, type ToolUsage } from "../src/index.ts";

const NOW = Date.parse("2026-09-28T12:00:00.000Z");
const DAY = 86_400_000;

describe("schemaTokens", () => {
  it("counts each tool's definition as the model gets it, with the steering estimate", () => {
    const tool = { name: "echo", description: "Echo the text back.", inputSchema: { type: "object", properties: { text: { type: "string" } } } };
    const expected = estimateTokens(JSON.stringify({ name: "mcp:demo.echo", description: "Echo the text back.", input_schema: tool.inputSchema }));
    expect(schemaTokens("demo", [tool])).toBe(expected);
    expect(schemaTokens("demo", [tool, { ...tool, name: "echo2" }])).toBeGreaterThan(expected);
    expect(schemaTokens("demo", [])).toBe(0);
    // A tool without a description gets the default one the engine sends.
    expect(schemaTokens("demo", [{ name: "bare", inputSchema: {} }])).toBe(estimateTokens(JSON.stringify({ name: "mcp:demo.bare", description: "The bare tool of the demo MCP server.", input_schema: { type: "object" } })));
  });
});

describe("meter", () => {
  const servers: MeterServer[] = [
    { name: "big", connected: true, schemaTokens: 6000 },
    { name: "used", connected: true, schemaTokens: 3000 },
    { name: "small", connected: true, schemaTokens: 500 },
    { name: "off", connected: false, schemaTokens: 9000 },
    { name: "a.b", connected: true, schemaTokens: 100 },
    { name: "a", connected: true, schemaTokens: 100 },
  ];
  const usage: ToolUsage[] = [
    { name: "mcp:used.run", recentCalls: 2, lastAt: "2026-09-27T10:00:00.000Z" },
    { name: "mcp:used.other", recentCalls: 1, lastAt: "2026-09-28T10:00:00.000Z" },
    { name: "mcp:big.old", recentCalls: 0, lastAt: "2026-08-01T10:00:00.000Z" },
    { name: "mcp:a.b.tool", recentCalls: 1, lastAt: "2026-09-28T09:00:00.000Z" },
    { name: "mcp:gone.tool", recentCalls: 5, lastAt: "2026-09-28T09:00:00.000Z" },
  ];

  it("totals connected servers, attributes calls, and suggests the unused ones over the threshold, largest first", () => {
    const result = meter({ servers, usage, now: NOW });
    expect(result).toMatchObject({ approx: true, totalTokens: 9700, thresholdTokens: 8000, overThreshold: true, unusedDays: 7 });
    expect(result.servers.find((server) => server.name === "used")).toEqual({ name: "used", tokens: 3000, recentCalls: 3, lastUsedAt: "2026-09-28T10:00:00.000Z", unused: false });
    // Called long ago: still unused, but the last call is shown.
    expect(result.servers.find((server) => server.name === "big")).toMatchObject({ unused: true, lastUsedAt: "2026-08-01T10:00:00.000Z" });
    // Dotted names: the longest server name wins, so `a` isn't credited with `a.b`'s call.
    expect(result.servers.find((server) => server.name === "a.b")).toMatchObject({ recentCalls: 1, unused: false });
    expect(result.servers.find((server) => server.name === "a")).toMatchObject({ recentCalls: 0, unused: true });
    // A server that isn't connected costs nothing and isn't suggested.
    expect(result.servers.find((server) => server.name === "off")).toMatchObject({ tokens: 0 });
    expect(result.suggestions.map((suggestion) => suggestion.name)).toEqual(["big", "small", "a"]);
  });

  it("suggests nothing at or under the threshold, and takes a configured threshold and window", () => {
    expect(meter({ servers, usage, now: NOW, query: { thresholdTokens: 9700 } })).toMatchObject({ overThreshold: false, suggestions: [] });
    expect(meter({ servers, usage, now: NOW, query: { thresholdTokens: 1000, unusedDays: 30 } })).toMatchObject({ thresholdTokens: 1000, unusedDays: 30, overThreshold: true });
  });

  it("property: the total is the connected servers' sum, and suggestions are unused, costly, sorted, and only over the threshold", () => {
    const server = fc.record({ name: fc.stringMatching(/^[a-z]{1,6}$/), connected: fc.boolean(), schemaTokens: fc.nat({ max: 20_000 }) });
    const servers = fc.uniqueArray(server, { selector: (entry) => entry.name, maxLength: 8 });
    fc.assert(
      fc.property(servers, fc.subarray(["run", "read"]), fc.integer({ min: 1, max: 50_000 }), (list, tools, threshold) => {
        const calls: ToolUsage[] = list.filter((_, index) => index % 2 === 0).flatMap((entry) => tools.map((tool) => ({ name: `mcp:${entry.name}.${tool}`, recentCalls: 1, lastAt: "2026-09-28T00:00:00.000Z" })));
        const result = meter({ servers: list, usage: calls, now: NOW, query: { thresholdTokens: threshold } });
        const total = list.filter((entry) => entry.connected).reduce((sum, entry) => sum + entry.schemaTokens, 0);
        expect(result.totalTokens).toBe(total);
        expect(result.overThreshold).toBe(total > threshold);
        if (!result.overThreshold) expect(result.suggestions).toEqual([]);
        for (const suggestion of result.suggestions) {
          const row = result.servers.find((entry) => entry.name === suggestion.name);
          expect(row?.unused).toBe(true);
          expect(suggestion.tokens).toBeGreaterThan(0);
        }
        const tokens = result.suggestions.map((suggestion) => suggestion.tokens);
        expect(tokens).toEqual([...tokens].sort((a, b) => b - a));
      }),
    );
  });
});

describe("the turn store's toolUsage", () => {
  it("reads each mcp: tool's calls since the window's start and its last call", () => {
    const db = openDatabase(":memory:");
    migrate(db);
    const sessionId = SessionId.parse("ses_00000000000000000000000001");
    const turnId = TurnId.parse("trn_00000000000000000000000001");
    const at = new Date(NOW - 30 * DAY).toISOString();
    createSessionStore(db).insert(Session.parse({ id: sessionId, title: "t", titleSource: "user", type: "vibe", mode: "autopilot", status: "idle", pinned: false, model: null, effort: null, agent: "build", createdAt: at, updatedAt: at }));
    const turns = createTurnStore(db);
    turns.insertTurn({ id: turnId, sessionId, ordinal: 1, state: "completed", prompt: "go", operationKey: null, requestFingerprint: "f", step: 1, error: null, agent: "build", model: null, effort: null, attachments: [], createdAt: at, updatedAt: at, endedAt: at });
    const call = (position: number, name: string, daysAgo: number) => ({ id: `call-${position}`, turnId, step: 1, position, providerCallId: `p${position}`, name, args: {}, effect: "side-effect" as const, idempotencyKey: `k${position}`, status: "completed" as const, output: "ok", isError: false, editedFiles: [], createdAt: new Date(NOW - daysAgo * DAY).toISOString(), startedAt: null, endedAt: null });
    turns.insertToolCalls([call(1, "mcp:demo.echo", 1), call(2, "mcp:demo.echo", 2), call(3, "mcp:demo.old", 20), call(4, "read", 1), call(5, "mcp_demo.echo", 1)]);
    expect(turns.toolUsage({ prefix: "mcp:", since: windowStart(NOW, 7) })).toEqual([
      { name: "mcp:demo.echo", recentCalls: 2, lastAt: new Date(NOW - DAY).toISOString() },
      { name: "mcp:demo.old", recentCalls: 0, lastAt: new Date(NOW - 20 * DAY).toISOString() },
    ]);
    db.close();
  });
});
