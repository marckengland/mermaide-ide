// Task 4.10 (R52.1): schema versions of the `.mermaide/` formats. Legacy (v0) files from
// fixtures/migrations/v0 are migrated when the compiler loads them, with a `.bak-v0` backup and a
// log line; files from a newer Mermaide (fixtures/migrations/newer) load read-only with a config
// problem and are never rewritten; the config package's own writers (connectors.yaml modes,
// lock.json) refuse newer files and migrate older ones first; and another tool's folder read in
// place is never written.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { appendRules } from "@mermaide/policy";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigService, FORMAT_VERSIONS, KiroConnector, LockError, prepareConfigWrite, upgradeConfig, versionStatus, writeLockEntries, type ConfigMigration } from "../src/index.ts";
import type { SchemaName } from "../src/validate.ts";
import { tempDirs, writeTree, type Dirs } from "./support.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures", "migrations");
const fixture = (name: string): string => readFileSync(path.join(FIXTURES, name), "utf8");

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function dirs(): Dirs {
  const made = tempDirs();
  cleanups.push(made.root);
  return made;
}

function service(d: Dirs, connectors: ConstructorParameters<typeof ConfigService>[0]["connectors"] = []) {
  const logs: { message: string; data: Readonly<Record<string, unknown>> }[] = [];
  const config = new ConfigService({ workspace: d.workspace, userConfigDir: d.userDir, home: d.home, connectors, log: (message, data) => logs.push({ message, data }) });
  return { config, logs };
}

const parse = (file: string): unknown => (file.endsWith(".json") ? JSON.parse(readFileSync(file, "utf8")) : parseYaml(readFileSync(file, "utf8")));

describe("the version table", () => {
  it("gives every schema a version and a legacy step for each of Mermaide's own formats", () => {
    const schemas: SchemaName[] = ["steering", "hooks", "agent", "skill", "command", "pearl", "package", "mcp", "permissions", "models", "connectors", "spec", "project", "lock", "research", "memory"];
    expect(Object.keys(FORMAT_VERSIONS).sort()).toEqual([...schemas].sort());
    for (const schema of schemas) {
      expect(FORMAT_VERSIONS[schema].current).toBe(1);
      // Formats shared with other tools read a missing version as 1; Mermaide's own read it as v0.
      expect(versionStatus(schema, {})).toEqual(FORMAT_VERSIONS[schema].missing === "legacy" ? { status: "older", version: 0 } : { status: "current", version: 1 });
    }
    expect(versionStatus("hooks", { version: "v1" })).toEqual({ status: "current", version: 1 });
    expect(versionStatus("hooks", { version: "v3" })).toEqual({ status: "newer", version: 3 });
    expect(versionStatus("permissions", { version: 2 })).toEqual({ status: "newer", version: 2 });
    expect(versionStatus("permissions", { version: "one" })).toEqual({ status: "unknown", value: "one" });
    expect(versionStatus("package", { version: "3.0.0", manifestVersion: 2 })).toEqual({ status: "newer", version: 2 });
    // SKILL.md has no version field at all: it's always read as 1.
    expect(versionStatus("skill", { version: 9 })).toEqual({ status: "current", version: 1 });
  });

  it("says why a v0 file can't be migrated instead of guessing", () => {
    const text = JSON.stringify({ name: "By hand", when: { type: "userTriggered" }, then: { type: "askAgent", prompt: "x" } });
    const upgrade = upgradeConfig({ schema: "hooks", text, data: JSON.parse(text), name: "manual" });
    expect(upgrade).toMatchObject({ status: "failed", version: 0 });
    expect(upgrade.status === "failed" && upgrade.message).toMatch(/Kiro IDE hook.*userTriggered/);
  });
});

/** Each v0 fixture, where it goes in `.mermaide/`, and what the v1 file must hold. */
const V0_CASES: readonly { readonly fixture: string; readonly target: string; readonly schema: SchemaName; readonly check: (data: unknown, text: string) => void }[] = [
  {
    fixture: "permissions.yaml",
    target: "permissions.yaml",
    schema: "permissions",
    check: (data, text) => {
      expect(data).toEqual({ version: 1, defaults: { shell: "ask" }, rules: [{ kind: "shell", pattern: "npm test*", decision: "allow" }, { kind: "write", pattern: "dist/**", decision: "deny" }] });
      // Comments and layout are kept; the version goes first.
      expect(text).toContain("# tests are safe");
      expect(text.split("\n").find((line) => !line.startsWith("#"))).toBe("version: 1");
    },
  },
  {
    fixture: "permissions-kiro.yaml",
    target: "permissions.yaml",
    schema: "permissions",
    check: (data) => expect(data).toEqual({ version: 1, rules: [{ kind: "shell", decision: "allow", pattern: "npm run lint*" }, { kind: "write", decision: "deny", pattern: "secrets/**" }] }),
  },
  {
    fixture: "hooks.json",
    target: "hooks/lint.json",
    schema: "hooks",
    check: (data) => expect(data).toEqual({ version: "v1", hooks: [{ name: "Lint on save", trigger: "PostFileSave", matcher: "\\.ts$", action: { type: "command", command: "npm run lint" } }] }),
  },
  {
    fixture: "hooks-kiro-ide.json",
    target: "hooks/docs.json",
    schema: "hooks",
    check: (data) => expect(data).toMatchObject({ version: "v1", hooks: [{ name: "Update docs", trigger: "PostFileSave", enabled: true, action: { type: "agent", prompt: "Update docs/ for the change." } }] }),
  },
  { fixture: "connectors.yaml", target: "connectors.yaml", schema: "connectors", check: (data) => expect(data).toEqual({ version: 1, connectors: { kiro: { mode: "read" } } }) },
  { fixture: "models.yaml", target: "models.yaml", schema: "models", check: (data) => expect(data).toEqual({ version: 1, roles: { cheap: ["ollama/qwen3:4b"] } }) },
  { fixture: "spec.json", target: "specs/login/spec.json", schema: "spec", check: (data) => expect(data).toEqual({ version: 1, workflow: "requirements-first", phase: "requirements", approvals: {} }) },
  { fixture: "project.json", target: "project.json", schema: "project", check: (data) => expect(data).toEqual({ version: 1, test: "npm test", lint: "npm run lint" }) },
  { fixture: "lock.json", target: "lock.json", schema: "lock", check: (data) => expect(data).toEqual({ version: 1, items: [] }) },
];

describe("migrating legacy (v0) files", () => {
  for (const testCase of V0_CASES) {
    it(`migrates v0/${testCase.fixture} with a .bak-v0 backup, and logs what changed`, async () => {
      const d = dirs();
      const original = fixture(path.join("v0", testCase.fixture));
      const file = path.join(d.workspace, ".mermaide", ...testCase.target.split("/"));
      writeTree(path.join(d.workspace, ".mermaide"), { [testCase.target]: original });
      const { config, logs } = service(d);
      const snapshot = await config.compile();

      const text = readFileSync(file, "utf8");
      const data = parse(file);
      testCase.check(data, text);
      expect(versionStatus(testCase.schema, data).status).toBe("current");
      expect(readFileSync(`${file}.bak-v0`, "utf8")).toBe(original);
      const label = testCase.schema === "hooks" ? ["v0", "v1"] : ["0", "1"];
      expect(snapshot.migrations).toEqual([expect.objectContaining({ file, schema: testCase.schema, from: label[0], to: label[1], backup: `${file}.bak-v0`, written: true }) satisfies ConfigMigration]);
      expect(snapshot.migrations[0]?.changes.length).toBeGreaterThan(0);
      expect(snapshot.files.find((loaded) => loaded.path === file)).toEqual({ path: file, schema: testCase.schema, valid: true });
      expect(snapshot.problems.filter((problem) => problem.file === file)).toEqual([]);
      expect(logs).toContainEqual({ message: "migrated a config file to the current schema version", data: expect.objectContaining({ file, from: label[0], to: label[1], backup: `${file}.bak-v0` }) });

      // The next compile finds a current file: nothing is migrated or logged again.
      logs.length = 0;
      const again = await config.compile();
      expect(again.migrations).toEqual([]);
      expect(readFileSync(file, "utf8")).toBe(text);
      expect(logs.filter((line) => line.message.startsWith("migrated"))).toEqual([]);
    });
  }

  it("loads the migrated file's items in the same compile", async () => {
    const d = dirs();
    writeTree(path.join(d.workspace, ".mermaide"), { "hooks/docs.json": fixture("v0/hooks-kiro-ide.json"), "permissions.yaml": fixture("v0/permissions.yaml") });
    const snapshot = await service(d).config.compile();
    expect(snapshot.effective.map((item) => item.id)).toEqual(expect.arrayContaining(["hook:docs", "permission:workspace:mermaide"]));
    expect(snapshot.permissionLayers.find((layer) => layer.source === "workspace")).toMatchObject({ config: { version: 1, rules: expect.arrayContaining([expect.objectContaining({ pattern: "npm test*" })]) } });
  });

  it("never overwrites an earlier backup: a different original goes to .bak-v0.2", async () => {
    const d = dirs();
    const file = path.join(d.workspace, ".mermaide", "project.json");
    writeTree(path.join(d.workspace, ".mermaide"), { "project.json": fixture("v0/project.json"), "project.json.bak-v0": "an older backup\n" });
    await service(d).config.compile();
    expect(readFileSync(`${file}.bak-v0`, "utf8")).toBe("an older backup\n");
    expect(readFileSync(`${file}.bak-v0.2`, "utf8")).toBe(fixture("v0/project.json"));
  });

  it("reports a v0 file it can't migrate and leaves it (and no backup) as it was", async () => {
    const d = dirs();
    const file = path.join(d.workspace, ".mermaide", "hooks", "manual.json");
    const text = `${JSON.stringify({ name: "By hand", when: { type: "userTriggered" }, then: { type: "askAgent", prompt: "x" } }, null, 2)}\n`;
    writeTree(path.join(d.workspace, ".mermaide"), { "hooks/manual.json": text });
    const snapshot = await service(d).config.compile();
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(existsSync(`${file}.bak-v0`)).toBe(false);
    expect(snapshot.problems).toContainEqual(expect.objectContaining({ file, path: "/version", message: expect.stringMatching(/can't be migrated.*left as it is/) }));
    expect(snapshot.effective.some((item) => item.id === "hook:manual")).toBe(false);
  });

  it("reads another tool's folder migrated in memory only: nothing in it is written", async () => {
    const d = dirs();
    const kiroHook = path.join(d.workspace, ".kiro", "hooks", "lint.json");
    writeTree(path.join(d.workspace, ".kiro"), { "hooks/lint.json": fixture("v0/hooks.json") });
    const snapshot = await service(d, [new KiroConnector()]).config.compile();
    expect(readFileSync(kiroHook, "utf8")).toBe(fixture("v0/hooks.json"));
    expect(existsSync(`${kiroHook}.bak-v0`)).toBe(false);
    expect(snapshot.migrations).toEqual([]);
    expect(snapshot.effective.find((item) => item.id === "hook:lint")?.source).toEqual({ connector: "kiro", path: kiroHook });
  });
});

/** Each newer fixture, where it goes, and the item it still loads (as far as this build understands it). */
const NEWER_CASES: readonly { readonly fixture: string; readonly target: string; readonly item?: string }[] = [
  { fixture: "permissions.yaml", target: "permissions.yaml", item: "permission:workspace:mermaide" },
  { fixture: "hooks.json", target: "hooks/remind.json", item: "hook:remind" },
  { fixture: "mcp.json", target: "settings/mcp.json", item: "mcp:local" },
  { fixture: "steering.md", target: "steering/newer.md", item: "steering:newer" },
  { fixture: "connectors.yaml", target: "connectors.yaml" },
  { fixture: "lock.json", target: "lock.json" },
  { fixture: "models.yaml", target: "models.yaml" },
  { fixture: "project.json", target: "project.json" },
];

describe("files from a newer Mermaide", () => {
  for (const testCase of NEWER_CASES) {
    it(`loads newer/${testCase.fixture} read-only with a config problem, and never rewrites it`, async () => {
      const d = dirs();
      const original = fixture(path.join("newer", testCase.fixture));
      const file = path.join(d.workspace, ".mermaide", ...testCase.target.split("/"));
      writeTree(path.join(d.workspace, ".mermaide"), { [testCase.target]: original });
      const { config } = service(d);
      const snapshot = await config.compile();
      await config.compile();
      expect(readFileSync(file, "utf8")).toBe(original);
      expect(existsSync(`${file}.bak-v2`)).toBe(false);
      expect(snapshot.migrations).toEqual([]);
      expect(snapshot.files.find((loaded) => loaded.path === file)).toMatchObject({ valid: true, readOnly: true });
      expect(snapshot.problems).toContainEqual(expect.objectContaining({ file, path: "/version", message: expect.stringMatching(/is version v?2, newer than this build of Mermaide understands \(v?1\), so it's read-only/) }));
      if (testCase.item) expect(snapshot.effective.map((item) => item.id)).toContain(testCase.item);
    });
  }

  it("applies a newer permissions.yaml's rules as this build understands them", async () => {
    const d = dirs();
    writeTree(path.join(d.workspace, ".mermaide"), { "permissions.yaml": fixture("newer/permissions.yaml") });
    const snapshot = await service(d).config.compile();
    expect(snapshot.permissionLayers.find((layer) => layer.source === "workspace")).toMatchObject({ config: { version: 1, rules: [{ kind: "shell", pattern: "make*", decision: "allow" }] } });
  });
});

describe("the config package's writers", () => {
  it("refuses to set a connector mode in a newer connectors.yaml", async () => {
    const d = dirs();
    const file = path.join(d.workspace, ".mermaide", "connectors.yaml");
    writeTree(path.join(d.workspace, ".mermaide"), { "connectors.yaml": fixture("newer/connectors.yaml") });
    const { config } = service(d, [new KiroConnector()]);
    await expect(config.setMode("kiro", "off")).rejects.toMatchObject({ kind: "conflict", message: expect.stringContaining("newer than this build of Mermaide") });
    expect(readFileSync(file, "utf8")).toBe(fixture("newer/connectors.yaml"));
  });

  it("migrates a v0 connectors.yaml (with its backup) before setting a mode in it", async () => {
    const d = dirs();
    const file = path.join(d.workspace, ".mermaide", "connectors.yaml");
    writeTree(path.join(d.workspace, ".mermaide"), { "connectors.yaml": fixture("v0/connectors.yaml") });
    const { config, logs } = service(d, [new KiroConnector()]);
    await config.setMode("kiro", "off");
    expect(parse(file)).toEqual({ version: 1, connectors: { kiro: { mode: "off" } } });
    expect(readFileSync(file, "utf8")).toContain("# Which tools' config Mermaide reads.");
    expect(readFileSync(`${file}.bak-v0`, "utf8")).toBe(fixture("v0/connectors.yaml"));
    expect(logs).toContainEqual({ message: "migrated a config file to the current schema version", data: expect.objectContaining({ file }) });
  });

  it("refuses to write a newer lock.json and migrates a v0 one first", () => {
    const d = dirs();
    const root = path.join(d.workspace, ".mermaide");
    const file = path.join(root, "lock.json");
    const entry = { id: "sync:kiro:steering/tech.md", kind: "sync" as const, source: "kiro", files: { a: "0".repeat(64) } };
    mkdirSync(root, { recursive: true });
    writeFileSync(file, fixture("newer/lock.json"));
    expect(() => writeLockEntries({ mermaideRoot: root, replaces: () => false, entries: [entry] })).toThrow(LockError);
    expect(readFileSync(file, "utf8")).toBe(fixture("newer/lock.json"));

    writeFileSync(file, fixture("v0/lock.json"));
    writeLockEntries({ mermaideRoot: root, replaces: () => false, entries: [entry] });
    expect(parse(file)).toEqual({ version: 1, items: [entry] });
    expect(readFileSync(`${file}.bak-v0`, "utf8")).toBe(fixture("v0/lock.json"));
  });

  it("prepareConfigWrite passes missing, current, and unparseable files through", () => {
    const d = dirs();
    const file = path.join(d.workspace, "permissions.yaml");
    expect(prepareConfigWrite({ file, schema: "permissions" })).toEqual({ ok: true });
    writeFileSync(file, "version: 1\n");
    expect(prepareConfigWrite({ file, schema: "permissions" })).toEqual({ ok: true });
    writeFileSync(file, "rules: [\n");
    expect(prepareConfigWrite({ file, schema: "permissions" })).toEqual({ ok: true });
    expect(existsSync(`${file}.bak-v0`)).toBe(false);
  });
});

describe("Always allow (the policy's permissions.yaml writer)", () => {
  const rule = { kind: "shell", pattern: "make test", decision: "allow" } as const;

  it("refuses to add a rule to a newer permissions.yaml, with or without the compiler's check", () => {
    const d = dirs();
    const file = path.join(d.workspace, "permissions.yaml");
    writeFileSync(file, fixture("newer/permissions.yaml"));
    for (const options of [{}, { prepare: prepareConfigWrite }]) {
      const result = appendRules(file, [rule], options);
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining("newer than this build of Mermaide") });
    }
    expect(readFileSync(file, "utf8")).toBe(fixture("newer/permissions.yaml"));
  });

  it("migrates a v0 permissions.yaml (with its backup) before adding the rule", () => {
    const d = dirs();
    const file = path.join(d.workspace, "permissions.yaml");
    writeFileSync(file, fixture("v0/permissions.yaml"));
    // Without the compiler's check it won't write a file it can't version.
    expect(appendRules(file, [rule])).toMatchObject({ ok: false, message: expect.stringContaining("has no version") });
    expect(readFileSync(file, "utf8")).toBe(fixture("v0/permissions.yaml"));
    expect(appendRules(file, [rule], { prepare: prepareConfigWrite })).toEqual({ ok: true, added: 1 });
    expect(parse(file)).toMatchObject({ version: 1, rules: [{ pattern: "npm test*" }, { pattern: "dist/**" }, rule] });
    expect(readFileSync(`${file}.bak-v0`, "utf8")).toBe(fixture("v0/permissions.yaml"));
  });
});
