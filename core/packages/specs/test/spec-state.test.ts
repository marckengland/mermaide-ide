import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigService } from "@mermaide/config";
import { afterEach, describe, expect, it } from "vitest";
import { allTasks, documentHash, formatSpecState, readSpecFolder, readSpecItem, readSpecState, PLAN_EXECUTION_OUTCOMES, SPEC_DOCUMENTS, SPEC_PHASES, SPEC_WORKFLOWS, updateSpecState, writeSpecState, type SpecState } from "../src/index.ts";

const SCHEMA_FILE = fileURLToPath(new URL("../../../../schemas/v1/spec.schema.json", import.meta.url));
const SHA = "b".repeat(64);
const STATE: SpecState = {
  version: 1,
  workflow: "requirements-first",
  phase: "executing",
  approvals: { requirements: { sha256: SHA, at: "2026-09-26T10:00:00Z" }, design: { sha256: SHA, at: "2026-09-26T11:00:00Z" }, tasks: null },
  runs: { "1.1": [{ sessionId: "s1", executor: "external:claude-code", model: "anthropic/claude-sonnet-5", role: "backend", attempts: 2, costUsd: 0.41, verification: "passed", at: "2026-09-26T12:00:00Z" }], "2.4b": [] },
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (): string => {
  // Canonical (the native realpath expands Windows 8.3 short names), as the config compiler reports paths.
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "mermaide-spec-state-")));
  dirs.push(dir);
  return dir;
};

describe("the spec.json schema", () => {
  it("matches the typed constants: workflows, phases, and approval documents", () => {
    const schema = JSON.parse(readFileSync(SCHEMA_FILE, "utf8"));
    expect(schema.properties.workflow.enum).toEqual([...SPEC_WORKFLOWS]);
    expect(schema.properties.phase.enum).toEqual([...SPEC_PHASES]);
    expect(Object.keys(schema.properties.approvals.properties)).toEqual([...SPEC_DOCUMENTS]);
    expect(schema.properties.execution.properties.outcome.enum).toEqual([...PLAN_EXECUTION_OUTCOMES]);
    expect(schema.required).toEqual(["version", "workflow", "phase", "approvals"]);
  });

  it("hashes documents as SHA-256 hex", () => {
    expect(documentHash("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(documentHash(Buffer.from("abc"))).toBe(documentHash("abc"));
  });
});

describe("reading and writing spec.json", () => {
  it("reads earlier receipts and rewrites pre-release inline diagnostics using the v1 check fields", () => {
    const file = path.join(tempDir(), "spec.json");
    const at = "2026-09-26T12:00:00Z";
    const marker = "[Mermaide verification: denied loopback listener]\n";
    const legacy = { name: "test", command: "npm test", scope: "full", status: "timeout", exitCode: 124, durationMs: 5, output: "Waiting for a response", sandboxed: true } as const;
    const denial = { ...legacy, status: "failed", exitCode: 1, output: "Error: listen EPERM: operation not permitted 127.0.0.1", diagnostic: "loopback_listener_denied" } as const;
    const fixture: SpecState = { ...STATE, runs: { "1.1": [{
      sessionId: "ses_00000000000000000000000000", executor: "mermaide", attempts: 1, at,
      attemptResults: [{ attempt: 1, turnId: null, turn: "completed", verification: "failed", checks: [legacy, denial], startedAt: at, durationMs: 5 }],
    }] } };
    writeFileSync(file, JSON.stringify(fixture));
    expect(readSpecState(file)).toMatchObject({ ok: true, state: fixture });
    expect(updateSpecState({ file, update: state => state })).toEqual({ ok: true, changed: true });
    const saved = JSON.parse(readFileSync(file, "utf8")).runs["1.1"][0].attemptResults[0].checks;
    expect(saved[0]).toEqual(legacy);
    expect(saved[1]).not.toHaveProperty("diagnostic");
    expect(saved[1].output).toBe(marker + denial.output);
    expect(readSpecState(file)).toMatchObject({ ok: true, state: fixture });

    // A command can print this text without the verifier assigning a diagnostic.
    const [run] = fixture.runs!["1.1"]!;
    const [attempt] = run!.attemptResults!;
    const commandOutput = { ...legacy, output: marker + legacy.output };
    const spoofed: SpecState = { ...fixture, runs: { "1.1": [{ ...run!, attemptResults: [{ ...attempt!, checks: [commandOutput] }] }] } };
    expect(writeSpecState({ file, state: spoofed }).ok).toBe(true);
    const read = readSpecState(file);
    expect(read.ok && read.state.runs?.["1.1"]?.[0]?.attemptResults?.[0]?.checks[0]).toEqual({ ...commandOutput, output: "\n" + commandOutput.output });
  });

  it("writes a valid state atomically and reads it back", () => {
    const file = path.join(tempDir(), "specs", "login", "spec.json");
    expect(writeSpecState({ file, state: STATE })).toEqual({ ok: true, changed: true });
    expect(readFileSync(file, "utf8")).toBe(formatSpecState(STATE));
    expect(readSpecState(file)).toEqual({ ok: true, state: STATE, readOnly: false });
    expect(writeSpecState({ file, state: STATE })).toEqual({ ok: true, changed: false });
    // No temp file is left behind by the atomic write.
    expect(readdirSync(path.dirname(file))).toEqual(["spec.json"]);
    for (const workflow of SPEC_WORKFLOWS) expect(writeSpecState({ file, state: { ...STATE, workflow } })).toMatchObject({ ok: true });
  });

  it("refuses states that don't match the schema, writing nothing", () => {
    const file = path.join(tempDir(), "spec.json");
    const bad: unknown[] = [
      { ...STATE, workflow: "feature" },
      { ...STATE, phase: "coding" },
      { ...STATE, approvals: { requirements: { sha256: "short", at: "2026-09-26T10:00:00Z" } } },
      { ...STATE, approvals: { requirements: { sha256: SHA, at: "yesterday" } } },
      { ...STATE, runs: { "task-1": [] } },
      { ...STATE, runs: { "1": [{ sessionId: "s", executor: "claude", attempts: 1, at: "2026-09-26T10:00:00Z" }] } },
      { ...STATE, status: { "1.1": "completed" } },
    ];
    for (const state of bad) {
      // Deliberately invalid data, as an untyped caller could pass it.
      const result = writeSpecState({ file, state: state as SpecState });
      expect(result).toMatchObject({ ok: false, reason: "invalid" });
      expect(result.ok ? [] : result.issues.length).toBeGreaterThan(0);
    }
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, JSON.stringify({ ...STATE, phase: "coding" }));
    expect(readSpecState(file)).toMatchObject({ ok: false, reason: "invalid", issues: [expect.objectContaining({ path: "/phase" })] });
  });

  it("reads a legacy (v0) file migrated in memory, and migrates it on disk with a backup before writing", () => {
    const file = path.join(tempDir(), "spec.json");
    const legacy = `${JSON.stringify({ workflow: "feature", phase: "design", approvals: { requirements: { sha256: SHA, at: "2026-09-26T10:00:00Z" } } }, null, 2)}\n`;
    writeFileSync(file, legacy);
    const read = readSpecState(file);
    expect(read).toMatchObject({ ok: true, readOnly: false, state: { version: 1, workflow: "requirements-first", phase: "design" }, migrated: { from: 0, to: 1 } });
    expect(readFileSync(file, "utf8")).toBe(legacy);
    const result = updateSpecState({ file, update: (state) => ({ ...state, approvals: { ...state.approvals, design: { sha256: documentHash("# Design\n"), at: "2026-09-27T10:00:00Z" } } }) });
    expect(result).toMatchObject({ ok: true, changed: true, migration: { from: "0", to: "1", backup: `${file}.bak-v0`, written: true } });
    expect(readFileSync(`${file}.bak-v0`, "utf8")).toBe(legacy);
    expect(readSpecState(file)).toMatchObject({ ok: true, state: { workflow: "requirements-first", approvals: { design: { sha256: documentHash("# Design\n") } } } });
    expect(readSpecState(file)).not.toHaveProperty("migrated");
  });

  it("reads a newer file read-only and refuses to write it", () => {
    const file = path.join(tempDir(), "spec.json");
    const newer = JSON.stringify({ ...STATE, version: 2 });
    writeFileSync(file, newer);
    expect(readSpecState(file)).toMatchObject({ ok: true, readOnly: true, state: { version: 1, workflow: "requirements-first" } });
    expect(writeSpecState({ file, state: STATE })).toMatchObject({ ok: false, reason: "newer" });
    expect(updateSpecState({ file, update: (state) => state })).toMatchObject({ ok: false, reason: "newer" });
    expect(readFileSync(file, "utf8")).toBe(newer);
  });

  it("creates a missing file only from an initial state, and leaves a broken one alone", () => {
    const dir = tempDir();
    const file = path.join(dir, "spec.json");
    expect(readSpecState(file)).toMatchObject({ ok: false, reason: "missing" });
    expect(updateSpecState({ file, update: (state) => state })).toMatchObject({ ok: false, reason: "missing" });
    const initial: SpecState = { version: 1, workflow: "bugfix", phase: "bugfix", approvals: {} };
    expect(updateSpecState({ file, initial, update: (state) => ({ ...state, approvals: { bugfix: null } }) })).toMatchObject({ ok: true, changed: true });
    expect(readSpecState(file)).toEqual({ ok: true, readOnly: false, state: { ...initial, approvals: { bugfix: null } } });
    writeFileSync(file, "{ not json");
    expect(readSpecState(file)).toMatchObject({ ok: false, reason: "parse" });
    expect(updateSpecState({ file, initial, update: (state) => state })).toMatchObject({ ok: false, reason: "parse" });
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });
});

describe("spec folders", () => {
  it("reads a compiled spec item's state and task tree", async () => {
    const root = tempDir();
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    const dir = path.join(workspace, ".mermaide", "specs", "login");
    mkdirSync(dir, { recursive: true });
    mkdirSync(path.join(home, ".mermaide"), { recursive: true });
    writeFileSync(path.join(dir, "requirements.md"), "# Requirements\n");
    writeFileSync(path.join(dir, "tasks.md"), "- [ ] 1. Login\n  - [x] 1.1 Form\n    - _Requirements: 1.1_\n  - [ ]* 1.2 Property test\n");
    expect(writeSpecState({ file: path.join(dir, "spec.json"), state: STATE })).toMatchObject({ ok: true });
    const config = new ConfigService({ workspace, userConfigDir: path.join(home, ".mermaide"), home, connectors: [], log: () => undefined });
    const snapshot = await config.compile();
    const item = snapshot.effective.find((entry) => entry.kind === "spec");
    expect(item).toMatchObject({ id: "spec:login", data: { name: "login", spec: STATE } });
    expect(snapshot.problems).toEqual([]);
    const folder = item ? readSpecItem(item) : undefined;
    expect(folder).toMatchObject({ dir, name: "login", documents: ["requirements", "tasks"], state: { ok: true, state: STATE } });
    const tasks = folder?.tasks;
    expect(tasks?.ok ? allTasks(tasks.document).map((task) => [task.id, task.status, task.optional]) : undefined).toEqual([
      ["1", "not_started", false],
      ["1.1", "completed", false],
      ["1.2", "not_started", true],
    ]);
  });

  it("reads a folder without spec.json (a Kiro spec read in place)", () => {
    const dir = path.join(tempDir(), ".kiro", "specs", "search");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "tasks.md"), "- [-] 1. Search\n");
    const folder = readSpecFolder(dir);
    expect(folder).toMatchObject({ name: "search", documents: ["tasks"], state: undefined, tasks: { ok: true } });
  });
});
