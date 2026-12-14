// Task 5.4: `GET`/`PUT /mermaide/v1/project` on a real ProjectService. The Core proposes
// project.json from the workspace's manifests, saves what the user confirms or edits after a
// schema check, refuses to overwrite a file the user didn't review (409), keeps a cloned repo's
// file unconfirmed until then, and answers 503 without the service. Both routes go through the
// Host, Origin, and token checks.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Engine } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { ProjectService } from "@mermaide/project";
import { createClient, routes } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterEach, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { ScriptedModel } from "../../engine/test/support/scripted.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(options: { readonly files?: Readonly<Record<string, string>>; readonly withProject?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-project-routes-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "ws");
  mkdirSync(workspace, { recursive: true });
  for (const [file, content] of Object.entries(options.files ?? {})) {
    mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
    writeFileSync(path.join(workspace, file), content);
  }
  const db = openDatabase(":memory:");
  migrate(db);
  const { service: catalog, egress, dir } = testCatalog();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model: new ScriptedModel([]) });
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  const trustFile = path.join(root, "data", "project", "hash.json");
  const project = options.withProject === false ? undefined : new ProjectService({ workspace, trustFile });
  const app = createServer({
    engine,
    version: "1.2.3",
    token: TOKEN,
    status: { pid: 1, workspace, workspaceHash: "0".repeat(32), startedAt: "2026-09-29T10:00:00.000Z" },
    secrets: keychain,
    catalog,
    telemetry,
    providers,
    ...(project ? { project } : {}),
  });
  const port = await listenLoopback(app, 0);
  cleanups.push(async () => {
    await app.close();
    await engine.close();
    await egress.close();
    telemetry.close();
    db.close();
  });
  return { base: `http://127.0.0.1:${port}`, port, workspace, trustFile, client: createClient({ baseUrl: `http://127.0.0.1:${port}`, token: TOKEN }) };
}

/** A raw request, to set Host and Origin (fetch can't set Host). */
const raw = (url: string, method: string, headers: Record<string, string>, body?: string) =>
  new Promise<number>((resolve, reject) => {
    const request = httpRequest(url, { method, headers: { "content-type": "application/json", ...headers } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end(body);
  });

describe("project routes", () => {
  it("propose from the manifests with evidence, save the confirmed text, and refuse a stale base", async () => {
    const { client, workspace, trustFile } = await start({ files: { "Cargo.toml": '[package]\nname = "x"\nversion = "0.1.0"\n', Makefile: "lint:\n\ttrue\n" } });
    const got = await client.call("getProject", {});
    if (!got.ok) throw new Error(got.error.message);
    expect(got.value).toMatchObject({ status: "missing", current: null, commands: null });
    expect(got.value.detected.proposal).toMatchObject({ build: "cargo build", lint: "cargo clippy --all-targets" });
    expect(got.value.detected.candidates.find((candidate) => candidate.ecosystem === "make")).toEqual({ ecosystem: "make", field: "lint", value: "make lint", evidence: [{ file: "Makefile", key: "target lint", line: 1 }] });

    // The user edits the proposal before saving it.
    const edited = got.value.detected.text.replace("cargo clippy --all-targets", "make lint");
    const saved = await client.call("saveProject", { body: { text: edited, baseSha256: null } });
    if (!saved.ok) throw new Error(saved.error.message);
    expect(saved.value).toMatchObject({ written: true, state: { status: "confirmed", commands: { lint: "make lint" } } });
    expect(readFileSync(path.join(workspace, ".mermaide", "project.json"), "utf8")).toBe(edited);
    expect(JSON.parse(readFileSync(trustFile, "utf8")).sha256).toBe(saved.value.state.current?.sha256);

    // Saving again from the "no file" review is a 409, and nothing changes.
    const stale = await client.call("saveProject", { body: { text: got.value.detected.text, baseSha256: null } });
    expect(stale).toMatchObject({ ok: false, error: { status: 409, code: "conflict" } });
    expect(readFileSync(path.join(workspace, ".mermaide", "project.json"), "utf8")).toBe(edited);
  });

  it("a cloned repo's project.json is unconfirmed until confirmed; a bad text is a 400", async () => {
    const text = '{ "version": 1, "test": "sh ./run-anything.sh" }\n';
    const { client } = await start({ files: { ".mermaide/project.json": text } });
    const got = await client.call("getProject", {});
    if (!got.ok) throw new Error(got.error.message);
    expect(got.value).toMatchObject({ status: "unconfirmed", commands: null, current: { text } });
    const bad = await client.call("saveProject", { body: { text: '{ "version": 1, "tests": "x" }', baseSha256: got.value.current?.sha256 ?? null } });
    expect(bad).toMatchObject({ ok: false, error: { status: 400 } });
    const confirmed = await client.call("saveProject", { body: { text, baseSha256: got.value.current?.sha256 ?? null } });
    expect(confirmed).toMatchObject({ ok: true, value: { written: false, state: { status: "confirmed", commands: { test: "sh ./run-anything.sh" } } } });
    // A body the route schema refuses (a hash that isn't one) is a 400 before the service sees it.
    expect(await client.call("saveProject", { body: { text, baseSha256: "abc" } })).toMatchObject({ ok: false, error: { status: 400 } });
  });

  it("answers 503 without the service", async () => {
    const { client } = await start({ withProject: false });
    expect(await client.call("getProject", {})).toMatchObject({ ok: false, error: { status: 503 } });
    expect(await client.call("saveProject", { body: { text: "{}", baseSha256: null } })).toMatchObject({ ok: false, error: { status: 503 } });
  });

  it("checks the token, Host, and Origin on both routes", async () => {
    const { base, port, workspace } = await start();
    const url = `${base}${routes.getProject.path}`;
    const body = JSON.stringify({ text: '{ "version": 1, "test": "x" }', baseSha256: null });
    for (const method of ["GET", "PUT"] as const) {
      const payload = method === "PUT" ? body : undefined;
      expect(await raw(url, method, { host: `127.0.0.1:${port}` }, payload)).toBe(401);
      expect(await raw(url, method, { host: `127.0.0.1:${port}`, authorization: "Bearer wrong-token-0123456789-abcdefghijklmnop" }, payload)).toBe(401);
      expect(await raw(url, method, { host: `evil.example:${port}`, authorization: `Bearer ${TOKEN}` }, payload)).toBe(403);
      expect(await raw(url, method, { host: `127.0.0.1:${port}`, origin: "https://evil.example", authorization: `Bearer ${TOKEN}` }, payload)).toBe(403);
    }
    expect(() => readFileSync(path.join(workspace, ".mermaide", "project.json"))).toThrow();
    expect(await raw(url, "GET", { host: `127.0.0.1:${port}`, authorization: `Bearer ${TOKEN}` })).toBe(200);
  });
});
