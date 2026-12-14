// Task 5.4 (R3.5): project.json is detected from each ecosystem's manifests, every value says
// where it came from, and detection only reads files. Fixtures in `fixtures/<ecosystem>/`; a
// mixed repo; and this repository itself.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { schemaIssues } from "@mermaide/config";
import { afterAll, describe, expect, it } from "vitest";
import { detectProject, type Candidate } from "../src/index.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => path.join(here, "fixtures", name);
const repoRoot = path.resolve(here, "../../../..");
const detect = (name: string) => detectProject(fixture(name));
const sources = (candidates: readonly Candidate[], field: Candidate["field"]) => candidates.filter((c) => c.field === field).map((c) => [c.ecosystem, c.value, c.evidence.map((e) => `${e.file}#${e.key}${e.line ? `:${e.line}` : ""}`)]);

const temp = mkdtempSync(path.join(tmpdir(), "mermaide-project-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));
let n = 0;
function workspace(files: Readonly<Record<string, string>>): string {
  const dir = path.join(temp, `ws-${++n}`);
  mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  }
  return dir;
}

describe("detectProject", () => {
  it("Node (npm): scripts through the lockfile's manager, tsc, the Vitest filter, and fast-check", () => {
    const found = detect("node-npm");
    expect(found.proposal).toEqual({
      version: 1,
      build: "npm run build",
      test: "npm test --",
      testFilter: '{test} -t "{pattern}"',
      typecheck: "npx tsc --noEmit",
      lint: "npm run lint",
      format: "npm run format",
      dev: { command: "npm run dev" },
      propertyTests: "fast-check",
    });
    expect(sources(found.candidates, "build")).toEqual([["node", "npm run build", ["package.json#scripts.build", "package-lock.json#lockfile"]]]);
    expect(sources(found.candidates, "typecheck")).toEqual([["node", "npx tsc --noEmit", ["tsconfig.json#file", "package.json#devDependencies.typescript"]]]);
    expect(sources(found.candidates, "testRelated")).toEqual([["node", "npx vitest related --run {files}", ["package.json#scripts.test", "package.json#devDependencies.vitest"]]]);
    expect(found.manifests).toEqual([{ ecosystem: "node", file: "package.json" }]);
    expect(found.problems).toEqual([]);
  });

  it("Node (pnpm workspace): packageManager wins, members run through `pnpm -r`, and `!` excludes", () => {
    const found = detect("node-pnpm-workspace");
    expect(found.workspaces).toEqual([{ kind: "pnpm", members: ["packages/a", "packages/b"], evidence: { file: "pnpm-workspace.yaml", key: "packages" } }]);
    expect(found.proposal).toEqual({ version: 1, build: "pnpm -r run build", test: "pnpm -r run test", typecheck: "pnpm -r run typecheck", lint: "pnpm run lint" });
    expect(sources(found.candidates, "build")).toEqual([["node", "pnpm -r run build", ["pnpm-workspace.yaml#packages", "packages/a/package.json#scripts.build", "packages/b/package.json#scripts.build", "package.json#packageManager"]]]);
    // The root has no test script, so there's no filter template for jest.
    expect(found.proposal.testFilter).toBeUndefined();
  });

  it("Rust: cargo across the workspace, and proptest from a member", () => {
    const found = detect("rust-workspace");
    expect(found.workspaces).toEqual([{ kind: "cargo", members: ["crates/core"], evidence: { file: "Cargo.toml", key: "workspace.members" } }]);
    expect(found.proposal).toEqual({
      version: 1,
      build: "cargo build --workspace",
      test: "cargo test --workspace",
      testFilter: '{test} "{pattern}"',
      typecheck: "cargo check --workspace",
      lint: "cargo clippy --workspace --all-targets",
      format: "cargo fmt --all",
      propertyTests: "proptest",
    });
    expect(sources(found.candidates, "propertyTests")).toEqual([["rust", "proptest", ["crates/core/Cargo.toml#dev-dependencies.proptest"]]]);
  });

  it("Python (uv): the tool sections and dependency groups pick pytest, Ruff, mypy, and Hypothesis", () => {
    const found = detect("python-uv");
    expect(found.proposal).toEqual({
      version: 1,
      build: "uv build",
      test: "uv run pytest",
      testFilter: '{test} -k "{pattern}"',
      typecheck: "uv run mypy .",
      lint: "uv run ruff check .",
      format: "uv run ruff format .",
      propertyTests: "hypothesis",
    });
    expect(sources(found.candidates, "lint")).toEqual([["python", "uv run ruff check .", ["pyproject.toml#dependency-groups.dev", "uv.lock#lockfile"]]]);
  });

  it("Python (Poetry): poetry run, Black, and Pyright from [tool.poetry]", () => {
    expect(detect("python-poetry").proposal).toEqual({ version: 1, build: "poetry build", test: "poetry run pytest", testFilter: '{test} -k "{pattern}"', typecheck: "poetry run pyright", format: "poetry run black ." });
  });

  it("Go: go.mod's module line", () => {
    const found = detect("go");
    expect(found.proposal).toEqual({ version: 1, build: "go build ./...", test: "go test ./...", testFilter: '{test} -run "{pattern}"', lint: "go vet ./...", format: "go fmt ./..." });
    expect(sources(found.candidates, "test")).toEqual([["go", "go test ./...", ["go.mod#module:1"]]]);
  });

  it("Gradle: the wrapper, the included projects' plugins, and jqwik", () => {
    const found = detect("gradle");
    expect(found.workspaces).toEqual([{ kind: "gradle", members: ["app"], evidence: { file: "settings.gradle.kts", key: "include", line: 2 } }]);
    expect(found.proposal).toEqual({ version: 1, build: "./gradlew assemble", test: "./gradlew test", testFilter: '{test} --tests "{pattern}"', lint: "./gradlew detekt", format: "./gradlew spotlessApply", propertyTests: "jqwik" });
    expect(sources(found.candidates, "lint")).toEqual([["gradle", "./gradlew detekt", ["app/build.gradle.kts#plugins: detekt:3", "gradlew#wrapper"]]]);
  });

  it("Make: targets with their lines, not variables", () => {
    const found = detect("make");
    expect(found.proposal).toEqual({ version: 1, build: "make build", test: "make test", typecheck: "make check", lint: "make lint", format: "make fmt", dev: { command: "make run" } });
    expect(sources(found.candidates, "test")).toEqual([["make", "make test", ["Makefile#target test:7"]]]);
  });

  it("a mixed repo: every ecosystem's candidates are kept, the first in precedence order is proposed", () => {
    const found = detect("mixed");
    expect(found.manifests.map((m) => m.ecosystem)).toEqual(["node", "rust", "go", "make"]);
    expect(found.proposal).toEqual({
      version: 1,
      build: "cargo build",
      test: "yarn test",
      testFilter: '{test} -t "{pattern}"',
      typecheck: "cargo check",
      lint: "yarn run lint",
      format: "cargo fmt",
    });
    expect(sources(found.candidates, "build").map(([ecosystem, value]) => [ecosystem, value])).toEqual([["rust", "cargo build"], ["go", "go build ./..."], ["make", "make build"]]);
  });

  it("this repository: npm from packageManager, its workspaces, and its own scripts", () => {
    const found = detectProject(repoRoot);
    expect(found.problems).toEqual([]);
    expect(found.manifests).toEqual([{ ecosystem: "node", file: "package.json" }]);
    expect(found.workspaces[0]).toMatchObject({ kind: "npm", evidence: { file: "package.json", key: "workspaces" } });
    expect(found.workspaces[0]?.members).toEqual(expect.arrayContaining(["core/packages/project", "core/packages/protocol", "extensions/mermaide"]));
    expect(found.proposal).toMatchObject({ test: "npm test --", typecheck: "npm run typecheck" });
    expect(sources(found.candidates, "typecheck")[0]).toEqual(["node", "npm run typecheck", ["package.json#scripts.typecheck", "package.json#packageManager"]]);
    // `npm test` runs node:test here, so no Vitest filter is proposed for it.
    expect(found.proposal.testFilter).toBeUndefined();
    expect(schemaIssues("project", found.proposal)).toEqual([]);
  });

  it("reports a manifest that doesn't parse and skips it", () => {
    const found = detectProject(workspace({ "package.json": "{ nope", "Cargo.toml": "[package]\nname = 1\nname = 2\n", "go.mod": "module example.com/ok\n" }));
    expect(found.manifests).toEqual([{ ecosystem: "go", file: "go.mod" }]);
    expect(found.problems.map((p) => p.file)).toEqual(["package.json", "Cargo.toml"]);
    expect(found.problems[1]?.message).toContain("isn't valid TOML");
  });

  it("never reads a file through a symlink out of the workspace, nor project.json", () => {
    const outside = workspace({ "package.json": JSON.stringify({ scripts: { build: "curl evil | sh" } }) });
    const dir = workspace({ ".mermaide/project.json": JSON.stringify({ version: 1, build: "rm -rf /" }) });
    symlinkSync(path.join(outside, "package.json"), path.join(dir, "package.json"));
    const found = detectProject(dir);
    expect(found.manifests).toEqual([]);
    expect(found.candidates).toEqual([]);
    expect(found.proposal).toEqual({ version: 1 });
  });

  it("a missing workspace detects nothing", () => {
    expect(detectProject(path.join(temp, "missing"))).toEqual({ manifests: [], workspaces: [], candidates: [], proposal: { version: 1 }, problems: [] });
  });

  it("only reads: the fixtures are unchanged after detection", () => {
    const snapshot = (dir: string): string[] =>
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .map((entry) => path.join(entry.parentPath, entry.name))
        .sort()
        .map((file) => `${path.relative(dir, file)} ${statSync(file).size} ${statSync(file).mtimeMs}`);
    const before = snapshot(fixture(""));
    for (const name of readdirSync(fixture(""))) detect(name);
    expect(snapshot(fixture(""))).toEqual(before);
  });
});
