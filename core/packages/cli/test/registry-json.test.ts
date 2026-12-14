import { expect, it } from "vitest";
import { registryJson } from "../src/registry-json.ts";
it("uses registry egress and refuses oversized or failed responses", async () => {
  const calls: unknown[] = [];
  const port = { fetch: async (url: string, request: unknown) => { calls.push([url, request]); return new Response('{"value":1}'); } };
  expect(await registryJson(port, "https://registry.example/a", { method: "POST", body: "{}" })).toEqual({ value: 1 });
  expect(calls[0]).toMatchObject(["https://registry.example/a", { purpose: "registry", method: "POST", body: "{}" }]);
  await expect(registryJson({ fetch: async () => new Response("large".repeat(100)) }, "https://registry.example", {}, 20)).rejects.toThrow(/bounds/);
  await expect(registryJson({ fetch: async () => new Response("secret response", { status: 401 }) }, "https://registry.example", {})).rejects.toThrow("HTTP 401");
});
