import { expect, it } from "vitest";
import { SessionId, TurnId, ok } from "@mermaide/protocol";
import type { ModelRequest } from "@mermaide/engine";
import { DefaultModelClient } from "../src/default-model.ts";

it("resolves the role chain from each request while leaving an explicit model authoritative", async () => {
  const selected: string[] = [], resolved: string[] = [];
  const client = new DefaultModelClient({
    factory: { client: async (id: string) => { selected.push(id); return ok({ async *stream() { yield { type: "finish" as const, reason: "stop" as const }; } }); } },
    chain: (request: ModelRequest) => { resolved.push(request.sessionId); return Promise.resolve([request.sessionId.endsWith("1") ? "fake/frontend" : "fake/backend"]); },
  });
  const request: ModelRequest = { sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), step: 1, messages: [], tools: [] };
  const signal = new AbortController().signal;
  for await (const _ of client.stream(request, signal)) { /* drain */ }
  for await (const _ of client.stream({ ...request, model: "fake/pinned" }, signal)) { /* drain */ }
  expect(selected).toEqual(["fake/frontend", "fake/pinned"]);
  expect(resolved).toEqual([request.sessionId]);
});
