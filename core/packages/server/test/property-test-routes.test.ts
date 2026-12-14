// Task 5.5, R3.6: property-test offers through the routes, on a real spec engine: the offers for
// a spec's criteria (framework from the manifests), accepting some, which adds optional tasks to
// tasks.md and keeps its approval current (the spec doesn't go stale), then 400, 404, and 503.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Engine } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { ProjectService } from "@mermaide/project";
import { createClient } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { documentHash, PropertyTests, SpecEngine } from "@mermaide/specs";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { ScriptedModel } from "../../engine/test/support/scripted.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";
const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "mermaide-property-routes-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const SPEC = ".mermaide/specs/demo";
const REQUIREMENTS = `# Requirements
### Requirement 1: Parsing
#### Acceptance Criteria
1. THE parser SHALL, for any valid document, print it back to the same text.
2. WHEN the user saves, THE IDE SHALL show a toast.
### Requirement 2: Hashing
#### Acceptance Criteria
1. THE hash SHALL be deterministic.
`;
const TASKS = "# Implementation Plan\n\n- [ ] 1. Parser\n  - [x] 1.1 Write the parser\n    - _Requirements: 1.1, 1.2_\n- [ ] 2. Hash\n  - [ ] 2.1 Write the hash\n";

let count = 0;
async function start(options: { readonly withOffers?: boolean } = {}) {
  const ws = path.join(base, `p${(count += 1)}`);
  mkdirSync(path.join(ws, SPEC), { recursive: true });
  writeFileSync(path.join(ws, "package.json"), `${JSON.stringify({ name: "demo", scripts: { test: "vitest run" }, devDependencies: { "fast-check": "4.0.0" } }, null, 2)}\n`);
  writeFileSync(path.join(ws, SPEC, "requirements.md"), REQUIREMENTS);
  writeFileSync(path.join(ws, SPEC, "tasks.md"), TASKS);
  const approved = { sha256: documentHash(Buffer.from(TASKS)), at: "2026-09-29T12:00:00.000Z" };
  writeFileSync(path.join(ws, SPEC, "spec.json"), `${JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: { requirements: null, design: null, tasks: approved } }, null, 2)}\n`);
  const db = openDatabase(":memory:");
  migrate(db);
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model: new ScriptedModel([]), tools: [], delay: async () => undefined });
  const specs = new SpecEngine({ workspace: ws, host: engine });
  const project = new ProjectService({ workspace: ws });
  const propertyTests = new PropertyTests({
    specs,
    framework: () => {
      const state = project.state();
      return state.commands?.propertyTests ?? state.detected.proposal.propertyTests ?? null;
    },
  });
  const { service: catalog, egress, dir } = testCatalog();
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, status: { pid: 1, workspace: ws, workspaceHash: "0".repeat(32), startedAt: "2026-09-29T12:00:00.000Z" }, secrets: keychain, catalog, telemetry, providers, specs, project, ...(options.withOffers === false ? {} : { propertyTests }) });
  const url = `http://127.0.0.1:${await listenLoopback(app, 0)}`;
  cleanups.push(async () => {
    specs.close();
    await app.close();
    await engine.close();
    await egress.close();
    telemetry.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { ws, url, client: createClient({ baseUrl: url, token: TOKEN }), tasks: () => readFileSync(path.join(ws, SPEC, "tasks.md"), "utf8") };
}

describe("the property-test offer routes (R3.6)", () => {
  it("offers the property criteria, and accepting one adds an optional task that references it, keeping tasks.md approved", async () => {
    const h = await start();
    const listed = await h.client.call("listPropertyTestOffers", { params: { id: "demo" }, query: {} });
    expect(listed).toEqual({
      ok: true,
      value: {
        offers: [
          { criterion: "1.1", text: "THE parser SHALL, for any valid document, print it back to the same text.", phrase: "for any valid", task: "1.1", framework: "fast-check" },
          { criterion: "2.1", text: "THE hash SHALL be deterministic.", phrase: "deterministic", task: null, framework: "fast-check" },
        ],
      },
    });
    // Listing wrote nothing.
    expect(h.tasks()).toBe(TASKS);

    const added = await h.client.call("addPropertyTests", { params: { id: "demo" }, query: {}, body: { criteria: ["1.1"] } });
    expect(added).toEqual({ ok: true, value: { added: [{ criterion: "1.1", task: "1.2" }], offers: [expect.objectContaining({ criterion: "2.1" })] } });
    expect(h.tasks()).toBe(
      "# Implementation Plan\n\n- [ ] 1. Parser\n  - [x] 1.1 Write the parser\n    - _Requirements: 1.1, 1.2_\n  - [ ]* 1.2 Write a property test for criterion 1.1\n    - Property: THE parser SHALL, for any valid document, print it back to the same text.\n    - Use fast-check, the project's property-testing library\n    - _Requirements: 1.1_\n- [ ] 2. Hash\n  - [ ] 2.1 Write the hash\n",
    );
    // The acceptance is the review: the spec is still executing, not stale.
    expect(await h.client.call("getSpecStatus", { params: { id: "demo" }, query: {} })).toMatchObject({ ok: true, value: { phase: "executing" } });

    // No longer on offer, never was, or not a criterion id: 400, and tasks.md is untouched.
    const status = async (criteria: unknown) => (await fetch(`${h.url}/mermaide/v1/specs/demo/property-tests`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ criteria }) })).status;
    expect(await status(["1.1"])).toBe(400);
    expect(await status(["1.2"])).toBe(400);
    expect(await status(["one"])).toBe(400);
    expect(await status([])).toBe(400);
    const after = h.tasks();
    expect(await h.client.call("addPropertyTests", { params: { id: "demo" }, query: {}, body: { criteria: ["2.1"] } })).toMatchObject({ ok: true, value: { added: [{ criterion: "2.1", task: "3" }], offers: [] } });
    expect(h.tasks()).toBe(`${after}- [ ]* 3. Write a property test for criterion 2.1\n  - Property: THE hash SHALL be deterministic.\n  - Use fast-check, the project's property-testing library\n  - _Requirements: 2.1_\n`);
    expect(await h.client.call("getSpecStatus", { params: { id: "demo" }, query: {} })).toMatchObject({ ok: true, value: { phase: "executing" } });
  });

  it("answers 404 for an unknown spec and 503 without offers", async () => {
    const h = await start();
    expect(await h.client.call("listPropertyTestOffers", { params: { id: "nope" }, query: {} })).toMatchObject({ ok: false, error: { status: 404 } });
    expect(await h.client.call("addPropertyTests", { params: { id: "nope" }, query: {}, body: { criteria: ["1.1"] } })).toMatchObject({ ok: false, error: { status: 404 } });
    const without = await start({ withOffers: false });
    expect(await without.client.call("listPropertyTestOffers", { params: { id: "demo" }, query: {} })).toMatchObject({ ok: false, error: { status: 503 } });
  });
});
