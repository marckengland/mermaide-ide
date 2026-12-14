import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { Egress } from "@mermaide/egress";
import { CrewClient } from "../../src/crew/client.ts";

it("refuses a real Gateway redirect without forwarding its session cookie", async () => {
  const root = mkdtempSync(join(tmpdir(), "crew-wire-")); let forbidden = 0;
  const destination = createServer((_request, response) => { forbidden++; response.end("forbidden"); });
  const listen = (server: ReturnType<typeof createServer>) => new Promise<number>(resolve => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  const forbiddenPort = await listen(destination);
  const gateway = createServer((_request, response) => { response.writeHead(302, { location: `http://127.0.0.1:${forbiddenPort}/stolen` }); response.end(); });
  const port = await listen(gateway), network = new Egress({ auditLog: join(root, "audit.jsonl") });
  try {
    const client = new CrewClient({ baseURL: `http://127.0.0.1:${port}`, token: "fixture.cookie", signal: new AbortController().signal, fetch: (url, request) => network.fetch(url, request) });
    await expect(client.version()).rejects.toThrow(/Crew/); expect(forbidden).toBe(0);
  } finally { await network.close(); await Promise.all([gateway, destination].map(server => new Promise<void>(resolve => server.close(() => resolve())))); rmSync(root, { recursive: true, force: true }); }
});
