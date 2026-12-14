// Project command detection (R3.5; design: "Project commands (`.mermaide/project.json`)"): the
// `project/` module's detectors. They read the workspace's manifests and propose project.json:
//
// - Node: package.json scripts, run with the package manager its `packageManager` field or
//   lockfile names (npm, pnpm, yarn, bun); `tsc --noEmit` when there's a tsconfig.json and
//   TypeScript; Vitest/Jest for the related-tests command and the test filter; fast-check.
// - Rust: Cargo.toml (cargo build, test, check, clippy, fmt; `--workspace` for a workspace); proptest.
// - Python: pyproject.toml, run through uv, Poetry, Hatch, or PDM when the project uses one
//   (lockfile or `[tool.*]` table), with pytest, Ruff, mypy, Pyright, Black, and Hypothesis from
//   the dependencies and tool tables, and Hatch's default-environment scripts first.
// - Go: go.mod (go build, test, vet, fmt), across go.work's modules.
// - Gradle: build.gradle(.kts) and settings.gradle(.kts), through ./gradlew when the wrapper is
//   there; Detekt, ktlint, Checkstyle, Spotless, and jqwik from the build scripts.
// - Make: Makefile targets, filling what the others didn't find.
// - Monorepo roots: npm/yarn/bun `workspaces`, pnpm-workspace.yaml, Cargo `[workspace]`, uv
//   workspaces, go.work, and Gradle `include`s. A Node root without its own script runs the
//   members' scripts through the package manager.
//
// Every value carries its evidence: the file and the key, script, target, or line it came from.
// Detection only reads files (at most 1 MiB each, and only ones that resolve inside the
// workspace); it never runs a command, a package manager, or a build tool, and it never reads
// `.mermaide/project.json` (a cloned repo's file is only trusted once the user confirms it; see
// `service.ts`). A manifest that doesn't parse is a problem and is skipped. The same files give
// the same detection: members, dependencies, and targets are read in sorted, file order.
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { PROJECT_FIELDS, type Candidate, type Ecosystem, type Evidence, type EvidenceList, type ProjectDetection, type ProjectFile, type WorkspaceKind, type WorkspaceRoot, type DetectionProblem } from "./model.ts";
import { isTomlTable, parseToml, tomlGet, TomlError, type TomlTable, type TomlValue } from "./toml.ts";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_MEMBERS = 200;
/** npm's placeholder for a missing test script. */
const NPM_NO_TEST = /no test specified/;

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const stringsOf = (value: unknown): Readonly<Record<string, string>> => (isRecord(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {});
const evidence = (first: Evidence, ...rest: readonly (Evidence | undefined)[]): EvidenceList => [first, ...rest.filter((item): item is Evidence => item !== undefined)];

/** What the detectors share: the workspace, file reads, and what's been found so far. */
class Detection {
  readonly workspace: string;
  readonly candidates: Candidate[] = [];
  readonly manifests: { readonly ecosystem: Ecosystem; readonly file: string }[] = [];
  readonly workspaces: WorkspaceRoot[] = [];
  readonly problems: DetectionProblem[] = [];

  readonly #root: string | undefined;

  constructor(workspace: string) {
    this.workspace = workspace;
    try {
      this.#root = realpathSync(workspace);
    } catch {
      this.#root = undefined;
    }
  }

  /**
   * A workspace-relative path as an absolute one, if it exists and resolves (symlinks followed)
   * inside the workspace. A symlink out of a cloned repo is never read.
   */
  #absolute(file: string): string | undefined {
    if (this.#root === undefined) return undefined;
    try {
      const real = realpathSync(path.join(this.#root, ...file.split("/")));
      return real === this.#root || real.startsWith(this.#root.endsWith(path.sep) ? this.#root : `${this.#root}${path.sep}`) ? real : undefined;
    } catch {
      return undefined;
    }
  }

  isFile(file: string): boolean {
    const absolute = this.#absolute(file);
    // The name as written, case included: on a case-insensitive disk `makefile` finds `Makefile`,
    // and the evidence must name the file that's there.
    const name = file.split("/").at(-1) ?? file;
    try {
      return absolute !== undefined && statSync(absolute).isFile() && readdirSync(path.dirname(path.join(this.workspace, ...file.split("/")))).includes(name);
    } catch {
      return false;
    }
  }

  isDirectory(file: string): boolean {
    const absolute = this.#absolute(file);
    try {
      return absolute !== undefined && statSync(absolute).isDirectory();
    } catch {
      return false;
    }
  }

  /** Sub-folders of a workspace folder, without dot folders and node_modules. */
  folders(dir: string): string[] {
    const absolute = this.#absolute(dir);
    if (absolute === undefined) return [];
    try {
      return readdirSync(absolute, { withFileTypes: true })
        .filter((entry) => !entry.name.startsWith(".") && entry.name !== "node_modules" && (entry.isDirectory() || (entry.isSymbolicLink() && this.isDirectory(join(dir, entry.name)))))
        .map((entry) => entry.name)
        .sort();
    } catch {
      return [];
    }
  }

  /** A file's text, or undefined when it's missing; too large or unreadable is a problem. */
  read(file: string): string | undefined {
    const absolute = this.#absolute(file);
    if (absolute === undefined || !this.isFile(file)) return undefined;
    try {
      const size = statSync(absolute).size;
      if (size > MAX_FILE_BYTES) {
        this.problems.push({ file, message: `${file} is over 1 MiB, so it wasn't read.` });
        return undefined;
      }
      return readFileSync(absolute, "utf8");
    } catch (error) {
      this.problems.push({ file, message: `${file} couldn't be read: ${error instanceof Error ? error.message : String(error)}` });
      return undefined;
    }
  }

  readJson(file: string): Json | undefined {
    const text = this.read(file);
    if (text === undefined) return undefined;
    try {
      const data: Json = JSON.parse(text);
      return data;
    } catch (error) {
      this.problems.push({ file, message: `${file} isn't valid JSON: ${error instanceof Error ? error.message : String(error)}` });
      return undefined;
    }
  }

  readToml(file: string): TomlTable | undefined {
    const text = this.read(file);
    if (text === undefined) return undefined;
    try {
      return parseToml(text);
    } catch (error) {
      this.problems.push({ file, message: `${file} isn't valid TOML (${error instanceof TomlError ? error.message : String(error)}), so it was skipped.` });
      return undefined;
    }
  }

  manifest(ecosystem: Ecosystem, file: string): void {
    this.manifests.push({ ecosystem, file });
  }

  add(candidate: Candidate): void {
    this.candidates.push(candidate);
  }

  has(field: Candidate["field"]): boolean {
    return this.candidates.some((candidate) => candidate.field === field);
  }

  workspaceRoot(kind: WorkspaceKind, members: readonly string[], found: Evidence): void {
    this.workspaces.push({ kind, members, evidence: found });
  }

  /**
   * Expand workspace member patterns (`packages/*`, `apps/**`, `crates/core`) to folders inside
   * the workspace. `!` patterns exclude; `..` and absolute patterns are ignored.
   */
  members(patterns: readonly string[], marker: string): string[] {
    const found = new Set<string>();
    const excluded = new Set<string>();
    for (const raw of patterns) {
      const negated = raw.startsWith("!");
      const pattern = (negated ? raw.slice(1) : raw).replace(/^\.\//, "").replace(/\/+$/, "");
      if (pattern === "" || pattern.split("/").includes("..") || path.isAbsolute(pattern) || /^[A-Za-z]:/.test(pattern)) continue;
      const target = negated ? excluded : found;
      for (const dir of this.#expand(pattern.split("/"), "", 0)) if (this.isFile(join(dir, marker))) target.add(dir);
      if (found.size >= MAX_MEMBERS) break;
    }
    return [...found].filter((dir) => !excluded.has(dir)).sort().slice(0, MAX_MEMBERS);
  }

  #expand(segments: readonly string[], base: string, depth: number): string[] {
    const [segment, ...rest] = segments;
    if (segment === undefined) return base === "" ? [] : [base];
    if (depth > 8) return [];
    if (segment === "**") {
      const here = this.#expand(rest, base, depth + 1);
      const deeper = this.folders(base || ".").flatMap((name) => this.#expand(segments, join(base, name), depth + 1));
      return [...here, ...deeper];
    }
    if (segment === ".") return this.#expand(rest, base, depth);
    if (!/[*?[]/.test(segment)) {
      const next = join(base, segment);
      return this.isDirectory(next) ? this.#expand(rest, next, depth + 1) : [];
    }
    const matcher = globSegment(segment);
    return this.folders(base || ".").filter((name) => matcher.test(name)).flatMap((name) => this.#expand(rest, join(base, name), depth + 1));
  }
}

const join = (base: string, name: string): string => (base === "" || base === "." ? name : `${base}/${name}`);

/** One glob path segment (`*`, `?`, `[abc]`) as a regular expression. */
function globSegment(segment: string): RegExp {
  let source = "";
  for (let i = 0; i < segment.length; i += 1) {
    const char = segment[i] ?? "";
    if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else if (char === "[") {
      const end = segment.indexOf("]", i + 1);
      if (end > i + 1) {
        source += `[${segment.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
        i = end;
      } else source += "\\[";
    } else source += char.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

// --- Node ----------------------------------------------------------------------------------

type NodeManager = "npm" | "pnpm" | "yarn" | "bun";
interface NodeRunner {
  readonly manager: NodeManager;
  readonly evidence: Evidence | undefined;
  readonly run: (script: string) => string;
  readonly test: string;
  readonly exec: string;
  /** Run a script in every workspace member that has it. */
  readonly each: (script: string) => string;
}

const LOCKFILES: readonly (readonly [string, NodeManager])[] = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
];

function nodeRunner(context: Detection, pkg: Readonly<Record<string, unknown>>): NodeRunner {
  let manager: NodeManager = "npm";
  let found: Evidence | undefined;
  const declared = typeof pkg.packageManager === "string" ? /^(npm|pnpm|yarn|bun)@/.exec(pkg.packageManager)?.[1] : undefined;
  if (declared === "npm" || declared === "pnpm" || declared === "yarn" || declared === "bun") {
    manager = declared;
    found = { file: "package.json", key: "packageManager" };
  } else {
    const lock = LOCKFILES.find(([file]) => context.isFile(file));
    if (lock) {
      manager = lock[1];
      found = { file: lock[0], key: "lockfile" };
    }
  }
  const berry = context.isFile(".yarnrc.yml");
  switch (manager) {
    case "pnpm":
      return { manager, evidence: found, run: (script) => `pnpm run ${script}`, test: "pnpm test --", exec: "pnpm exec", each: (script) => `pnpm -r run ${script}` };
    case "yarn":
      return { manager, evidence: found, run: (script) => `yarn run ${script}`, test: "yarn test", exec: "yarn", each: (script) => (berry ? `yarn workspaces foreach -A run ${script}` : `yarn workspaces run ${script}`) };
    case "bun":
      return { manager, evidence: found, run: (script) => `bun run ${script}`, test: "bun run test", exec: "bunx", each: (script) => `bun run --filter '*' ${script}` };
    case "npm":
      return { manager, evidence: found, run: (script) => `npm run ${script}`, test: "npm test --", exec: "npx", each: (script) => `npm run ${script} --workspaces --if-present` };
    default: {
      const _exhaustive: never = manager;
      return _exhaustive;
    }
  }
}

/** Script names each field is read from, in order. */
const NODE_SCRIPTS = {
  build: ["build"],
  test: ["test"],
  typecheck: ["typecheck", "type-check", "check-types", "types", "tsc"],
  lint: ["lint"],
  format: ["format", "fmt", "prettier"],
} as const;

function detectNode(context: Detection): void {
  const data = context.readJson("package.json");
  if (data === undefined) return;
  if (!isRecord(data)) {
    context.problems.push({ file: "package.json", message: "package.json isn't a JSON object, so it was skipped." });
    return;
  }
  context.manifest("node", "package.json");
  const runner = nodeRunner(context, data);
  const scripts = stringsOf(data.scripts);
  const hasScript = (all: Readonly<Record<string, string>>, name: string) => all[name] !== undefined && !(name === "test" && NPM_NO_TEST.test(all[name] ?? ""));

  // Workspace members: `workspaces` (npm, yarn, bun) or pnpm-workspace.yaml.
  let memberPatterns: readonly string[] = [];
  let rootEvidence: Evidence | undefined;
  const declared = Array.isArray(data.workspaces) ? data.workspaces : isRecord(data.workspaces) && Array.isArray(data.workspaces.packages) ? data.workspaces.packages : undefined;
  if (declared) {
    memberPatterns = declared.filter((item): item is string => typeof item === "string");
    rootEvidence = { file: "package.json", key: "workspaces" };
  } else if (context.isFile("pnpm-workspace.yaml")) {
    const text = context.read("pnpm-workspace.yaml");
    try {
      const parsed: unknown = text === undefined ? undefined : parseYaml(text);
      if (isRecord(parsed) && Array.isArray(parsed.packages)) {
        memberPatterns = parsed.packages.filter((item): item is string => typeof item === "string");
        rootEvidence = { file: "pnpm-workspace.yaml", key: "packages" };
      }
    } catch (error) {
      context.problems.push({ file: "pnpm-workspace.yaml", message: `pnpm-workspace.yaml isn't valid YAML: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  const members = rootEvidence ? context.members(memberPatterns, "package.json").map((dir) => ({ dir, pkg: context.readJson(`${dir}/package.json`) })) : [];
  if (rootEvidence) {
    const kind: WorkspaceKind = runner.manager === "npm" ? "npm" : runner.manager;
    context.workspaceRoot(kind, members.map((member) => member.dir), rootEvidence);
  }

  // Dependencies of the root and the members, for the tools they use.
  const deps = new Map<string, Evidence>();
  for (const [file, pkg] of [["package.json", data] as const, ...members.map((member) => [`${member.dir}/package.json`, member.pkg] as const)]) {
    if (!isRecord(pkg)) continue;
    for (const group of ["dependencies", "devDependencies"] as const) {
      for (const name of Object.keys(stringsOf(pkg[group]))) if (!deps.has(name)) deps.set(name, { file, key: `${group}.${name}` });
    }
  }

  const managerEvidence = runner.evidence;
  for (const field of ["build", "test", "typecheck", "lint", "format"] as const) {
    const name = NODE_SCRIPTS[field].find((candidate) => hasScript(scripts, candidate));
    if (name) {
      context.add({ ecosystem: "node", field, value: field === "test" ? runner.test : runner.run(name), evidence: evidence({ file: "package.json", key: `scripts.${name}` }, managerEvidence) });
      continue;
    }
    if (!rootEvidence) continue;
    // A monorepo root without the script: run the members' scripts.
    const withScript = members.flatMap((member) => {
      const memberScripts = isRecord(member.pkg) ? stringsOf(member.pkg.scripts) : {};
      const script = NODE_SCRIPTS[field].find((candidate) => hasScript(memberScripts, candidate));
      return script ? [{ dir: member.dir, script }] : [];
    });
    const first = withScript[0];
    if (!first) continue;
    // The members' most common name for it.
    const script = first.script;
    context.add({
      ecosystem: "node",
      field,
      value: runner.each(script),
      evidence: evidence(rootEvidence, ...withScript.filter((member) => member.script === script).slice(0, 3).map((member) => ({ file: `${member.dir}/package.json`, key: `scripts.${member.script}` })), managerEvidence),
    });
  }

  const typescript = deps.get("typescript");
  if (!context.has("typecheck") && typescript && context.isFile("tsconfig.json")) {
    context.add({ ecosystem: "node", field: "typecheck", value: `${runner.exec} tsc --noEmit`, evidence: evidence({ file: "tsconfig.json", key: "file" }, typescript) });
  }

  // The filter and related-tests templates only when the root test script runs that runner:
  // `npm test -- -t x` means nothing to a test script that runs something else.
  const rootTest = hasScript(scripts, "test") ? (scripts.test ?? "") : undefined;
  const vitest = deps.get("vitest");
  const jest = deps.get("jest");
  const testTool =
    vitest && rootTest !== undefined && /\bvitest\b/.test(rootTest)
      ? { name: "vitest", related: `${runner.exec} vitest related --run {files}`, evidence: vitest }
      : jest && rootTest !== undefined && /\bjest\b/.test(rootTest)
        ? { name: "jest", related: `${runner.exec} jest --findRelatedTests {files}`, evidence: jest }
        : undefined;
  if (testTool) {
    const testEvidence: Evidence = { file: "package.json", key: "scripts.test" };
    context.add({ ecosystem: "node", field: "testFilter", value: '{test} -t "{pattern}"', evidence: evidence(testEvidence, testTool.evidence) });
    context.add({ ecosystem: "node", field: "testRelated", value: testTool.related, evidence: evidence(testEvidence, testTool.evidence) });
  }

  const dev = ["dev", "start"].find((name) => hasScript(scripts, name));
  if (dev) context.add({ ecosystem: "node", field: "dev", value: { command: runner.run(dev) }, evidence: evidence({ file: "package.json", key: `scripts.${dev}` }, managerEvidence) });

  const fastCheck = deps.get("fast-check") ?? deps.get("@fast-check/vitest") ?? deps.get("@fast-check/jest");
  if (fastCheck) context.add({ ecosystem: "node", field: "propertyTests", value: "fast-check", evidence: evidence(fastCheck) });
}

// --- Rust ----------------------------------------------------------------------------------

const tomlStrings = (value: TomlValue | undefined): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
const tomlKeys = (value: TomlValue | undefined): string[] => (isTomlTable(value) ? Object.keys(value) : []);

function detectRust(context: Detection): void {
  const cargo = context.readToml("Cargo.toml");
  if (!cargo) return;
  const workspace = tomlGet(cargo, "workspace");
  const hasPackage = isTomlTable(tomlGet(cargo, "package"));
  if (!isTomlTable(workspace) && !hasPackage) {
    context.problems.push({ file: "Cargo.toml", message: "Cargo.toml has no [package] or [workspace] table, so it was skipped." });
    return;
  }
  context.manifest("rust", "Cargo.toml");
  const found: Evidence = isTomlTable(workspace) ? { file: "Cargo.toml", key: "workspace" } : { file: "Cargo.toml", key: "package" };
  const members = isTomlTable(workspace) ? context.members(tomlStrings(tomlGet(workspace, "members")), "Cargo.toml") : [];
  if (isTomlTable(workspace)) context.workspaceRoot("cargo", members, { file: "Cargo.toml", key: "workspace.members" });
  const all = isTomlTable(workspace) ? " --workspace" : "";
  context.add({ ecosystem: "rust", field: "build", value: `cargo build${all}`, evidence: evidence(found) });
  context.add({ ecosystem: "rust", field: "test", value: `cargo test${all}`, evidence: evidence(found) });
  context.add({ ecosystem: "rust", field: "testFilter", value: '{test} "{pattern}"', evidence: evidence(found) });
  context.add({ ecosystem: "rust", field: "typecheck", value: `cargo check${all}`, evidence: evidence(found) });
  context.add({ ecosystem: "rust", field: "lint", value: `cargo clippy${all} --all-targets`, evidence: evidence(found) });
  context.add({ ecosystem: "rust", field: "format", value: isTomlTable(workspace) ? "cargo fmt --all" : "cargo fmt", evidence: evidence(found) });

  const manifests: [string, TomlTable][] = [["Cargo.toml", cargo]];
  for (const member of members) {
    const table = context.readToml(`${member}/Cargo.toml`);
    if (table) manifests.push([`${member}/Cargo.toml`, table]);
  }
  for (const [file, table] of manifests) {
    const key = [["dev-dependencies"], ["dependencies"], ["workspace", "dependencies"]].find((keys) => tomlKeys(tomlGet(table, ...keys)).includes("proptest"));
    if (key) {
      context.add({ ecosystem: "rust", field: "propertyTests", value: "proptest", evidence: evidence({ file, key: `${key.join(".")}.proptest` }) });
      break;
    }
  }
}

// --- Python --------------------------------------------------------------------------------

/** A PEP 508 requirement's normalized name (`Pytest_Cov>=4` is `pytest-cov`). */
const requirementName = (requirement: string): string | undefined => /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(requirement)?.[1]?.toLowerCase().replace(/[._]+/g, "-");

function pythonDependencies(pyproject: TomlTable): Map<string, Evidence> {
  const found = new Map<string, Evidence>();
  const add = (name: string | undefined, key: string) => {
    if (name && !found.has(name)) found.set(name, { file: "pyproject.toml", key });
  };
  const list = (keys: readonly string[]) => {
    for (const item of tomlStrings(tomlGet(pyproject, ...keys))) add(requirementName(item), keys.join("."));
  };
  const groups = (keys: readonly string[]) => {
    for (const group of tomlKeys(tomlGet(pyproject, ...keys))) list([...keys, group]);
  };
  const table = (keys: readonly string[]) => {
    for (const name of tomlKeys(tomlGet(pyproject, ...keys))) add(requirementName(name), keys.join("."));
  };
  list(["project", "dependencies"]);
  groups(["project", "optional-dependencies"]);
  groups(["dependency-groups"]);
  list(["tool", "uv", "dev-dependencies"]);
  table(["tool", "poetry", "dependencies"]);
  table(["tool", "poetry", "dev-dependencies"]);
  for (const group of tomlKeys(tomlGet(pyproject, "tool", "poetry", "group"))) table(["tool", "poetry", "group", group, "dependencies"]);
  for (const env of tomlKeys(tomlGet(pyproject, "tool", "hatch", "envs"))) {
    list(["tool", "hatch", "envs", env, "dependencies"]);
    list(["tool", "hatch", "envs", env, "extra-dependencies"]);
  }
  groups(["tool", "pdm", "dev-dependencies"]);
  return found;
}

type PythonRunner = { readonly name: "uv" | "poetry" | "hatch" | "pdm" | "python"; readonly prefix: string; readonly evidence: Evidence | undefined };

function pythonRunner(context: Detection, pyproject: TomlTable): PythonRunner {
  const tool = (name: string) => isTomlTable(tomlGet(pyproject, "tool", name));
  if (context.isFile("uv.lock")) return { name: "uv", prefix: "uv run ", evidence: { file: "uv.lock", key: "lockfile" } };
  if (context.isFile("poetry.lock")) return { name: "poetry", prefix: "poetry run ", evidence: { file: "poetry.lock", key: "lockfile" } };
  if (context.isFile("pdm.lock")) return { name: "pdm", prefix: "pdm run ", evidence: { file: "pdm.lock", key: "lockfile" } };
  if (tool("uv")) return { name: "uv", prefix: "uv run ", evidence: { file: "pyproject.toml", key: "tool.uv" } };
  if (tool("poetry")) return { name: "poetry", prefix: "poetry run ", evidence: { file: "pyproject.toml", key: "tool.poetry" } };
  if (isTomlTable(tomlGet(pyproject, "tool", "hatch", "envs")) || context.isFile("hatch.toml")) return { name: "hatch", prefix: "hatch run ", evidence: context.isFile("hatch.toml") ? { file: "hatch.toml", key: "file" } : { file: "pyproject.toml", key: "tool.hatch.envs" } };
  if (tool("pdm")) return { name: "pdm", prefix: "pdm run ", evidence: { file: "pyproject.toml", key: "tool.pdm" } };
  return { name: "python", prefix: "", evidence: undefined };
}

/** Hatch default-environment script names for each field. */
const HATCH_SCRIPTS = { build: ["build"], test: ["test", "tests"], typecheck: ["typecheck", "types", "type-check", "check-types"], lint: ["lint"], format: ["format", "fmt"] } as const;

function detectPython(context: Detection): void {
  const pyproject = context.readToml("pyproject.toml");
  if (!pyproject) return;
  context.manifest("python", "pyproject.toml");
  const runner = pythonRunner(context, pyproject);
  const deps = pythonDependencies(pyproject);
  const run = runner.evidence;
  const tool = (name: string): Evidence | undefined => (isTomlTable(tomlGet(pyproject, "tool", name)) ? { file: "pyproject.toml", key: `tool.${name}` } : undefined);
  const uses = (name: string, ...extra: (Evidence | undefined)[]): Evidence | undefined => deps.get(name) ?? tool(name) ?? extra.find((item) => item !== undefined);

  const uvMembers = tomlStrings(tomlGet(pyproject, "tool", "uv", "workspace", "members"));
  if (uvMembers.length > 0) context.workspaceRoot("uv", context.members(uvMembers, "pyproject.toml"), { file: "pyproject.toml", key: "tool.uv.workspace.members" });

  // Hatch scripts in the default environment come first: they're the project's own commands.
  const scripts = tomlGet(pyproject, "tool", "hatch", "envs", "default", "scripts");
  if (isTomlTable(scripts)) {
    for (const field of ["build", "test", "typecheck", "lint", "format"] as const) {
      const name = HATCH_SCRIPTS[field].find((candidate) => Object.hasOwn(scripts, candidate));
      if (name) context.add({ ecosystem: "python", field, value: `hatch run ${name}`, evidence: evidence({ file: "pyproject.toml", key: `tool.hatch.envs.default.scripts.${name}` }) });
    }
  }

  const backend = tomlGet(pyproject, "build-system", "build-backend");
  if (typeof backend === "string" || isTomlTable(tomlGet(pyproject, "build-system"))) {
    const command = { uv: "uv build", poetry: "poetry build", hatch: "hatch build", pdm: "pdm build", python: "python -m build" }[runner.name];
    context.add({ ecosystem: "python", field: "build", value: command, evidence: evidence({ file: "pyproject.toml", key: typeof backend === "string" ? "build-system.build-backend" : "build-system" }, run) });
  }
  const pytest = deps.get("pytest") ?? (isTomlTable(tomlGet(pyproject, "tool", "pytest")) ? { file: "pyproject.toml", key: "tool.pytest.ini_options" } : undefined) ?? (context.isFile("pytest.ini") ? { file: "pytest.ini", key: "file" } : undefined);
  if (pytest) {
    context.add({ ecosystem: "python", field: "test", value: runner.prefix ? `${runner.prefix}pytest` : "python -m pytest", evidence: evidence(pytest, run) });
    context.add({ ecosystem: "python", field: "testFilter", value: '{test} -k "{pattern}"', evidence: evidence(pytest) });
  }
  const ruff = uses("ruff", context.isFile("ruff.toml") ? { file: "ruff.toml", key: "file" } : undefined);
  if (ruff) {
    context.add({ ecosystem: "python", field: "lint", value: `${runner.prefix}ruff check .`, evidence: evidence(ruff, run) });
    context.add({ ecosystem: "python", field: "format", value: `${runner.prefix}ruff format .`, evidence: evidence(ruff, run) });
  }
  const black = uses("black");
  if (black) context.add({ ecosystem: "python", field: "format", value: `${runner.prefix}black .`, evidence: evidence(black, run) });
  const mypy = uses("mypy", context.isFile("mypy.ini") ? { file: "mypy.ini", key: "file" } : undefined);
  if (mypy) context.add({ ecosystem: "python", field: "typecheck", value: `${runner.prefix}mypy .`, evidence: evidence(mypy, run) });
  const pyright = uses("pyright", context.isFile("pyrightconfig.json") ? { file: "pyrightconfig.json", key: "file" } : undefined);
  if (pyright) context.add({ ecosystem: "python", field: "typecheck", value: `${runner.prefix}pyright`, evidence: evidence(pyright, run) });
  const hypothesis = deps.get("hypothesis");
  if (hypothesis) context.add({ ecosystem: "python", field: "propertyTests", value: "hypothesis", evidence: evidence(hypothesis) });
}

// --- Go ------------------------------------------------------------------------------------

/** The `use` directives of a go.work file (single and block form). */
function goWorkUses(text: string): { readonly dir: string; readonly line: number }[] {
  const uses: { dir: string; line: number }[] = [];
  let block = false;
  text.split("\n").forEach((raw, index) => {
    const line = raw.replace(/\/\/.*$/, "").trim();
    if (block) {
      if (line === ")") block = false;
      else if (line !== "") uses.push({ dir: line.replace(/^"|"$/g, ""), line: index + 1 });
      return;
    }
    if (/^use\s*\($/.test(line)) block = true;
    else {
      const single = /^use\s+(\S+)$/.exec(line);
      if (single?.[1]) uses.push({ dir: single[1].replace(/^"|"$/g, ""), line: index + 1 });
    }
  });
  return uses;
}

function detectGo(context: Detection): void {
  const mod = context.read("go.mod");
  const work = context.read("go.work");
  if (mod === undefined && work === undefined) return;
  let found: Evidence | undefined;
  if (mod !== undefined) {
    const index = mod.split("\n").findIndex((line) => /^module\s+\S+/.test(line.trim()));
    if (index < 0) context.problems.push({ file: "go.mod", message: "go.mod has no module line, so it was skipped." });
    else found = { file: "go.mod", key: "module", line: index + 1 };
  }
  let packages = "./...";
  if (work !== undefined) {
    const uses = goWorkUses(work).filter((use) => !use.dir.split("/").includes("..") && !path.isAbsolute(use.dir));
    const dirs = uses.map((use) => use.dir.replace(/^\.\/?/, "").replace(/\/+$/, "")).filter((dir) => dir === "" || context.isFile(`${dir}/go.mod`));
    if (dirs.length > 0) {
      context.workspaceRoot("go", dirs.map((dir) => dir || "."), { file: "go.work", key: "use", ...(uses[0] ? { line: uses[0].line } : {}) });
      packages = dirs.map((dir) => (dir === "" ? "./..." : `./${dir}/...`)).join(" ");
      found = { file: "go.work", key: "use", ...(uses[0] ? { line: uses[0].line } : {}) };
    }
  }
  if (!found) return;
  context.manifest("go", found.file);
  context.add({ ecosystem: "go", field: "build", value: `go build ${packages}`, evidence: evidence(found) });
  context.add({ ecosystem: "go", field: "test", value: `go test ${packages}`, evidence: evidence(found) });
  context.add({ ecosystem: "go", field: "testFilter", value: '{test} -run "{pattern}"', evidence: evidence(found) });
  context.add({ ecosystem: "go", field: "lint", value: `go vet ${packages}`, evidence: evidence(found) });
  context.add({ ecosystem: "go", field: "format", value: `go fmt ${packages}`, evidence: evidence(found) });
}

// --- Gradle --------------------------------------------------------------------------------

/** The first line (1-based) of a script that matches, with the file. */
function lineOf(file: string, text: string, pattern: RegExp, key: string): Evidence | undefined {
  const index = text.split("\n").findIndex((line) => pattern.test(line.replace(/\/\/.*$/, "")));
  return index < 0 ? undefined : { file, key, line: index + 1 };
}

/** `include ':app', ':lib'` and `include(":app", ":lib:core")` as folders. */
function gradleIncludes(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/^\s*include\s*\(?([^)\n]*)\)?/gm)) {
    for (const name of (match[1] ?? "").matchAll(/["']([^"']+)["']/g)) {
      const dir = (name[1] ?? "").replace(/^:/, "").replaceAll(":", "/");
      if (dir !== "" && !dir.split("/").includes("..")) found.push(dir);
    }
  }
  return found;
}

function detectGradle(context: Detection): void {
  const scripts = ["build.gradle.kts", "build.gradle", "settings.gradle.kts", "settings.gradle"].flatMap((file) => {
    const text = context.read(file);
    return text === undefined ? [] : [{ file, text }];
  });
  const build = scripts.find((script) => script.file.startsWith("build."));
  const settings = scripts.find((script) => script.file.startsWith("settings."));
  const manifest = build ?? settings;
  if (!manifest) return;
  context.manifest("gradle", manifest.file);
  const wrapper = context.isFile("gradlew");
  const gradle = wrapper ? "./gradlew" : "gradle";
  const found: Evidence = { file: manifest.file, key: "file" };
  const wrapperEvidence: Evidence | undefined = wrapper ? { file: "gradlew", key: "wrapper" } : undefined;
  const members = settings ? gradleIncludes(settings.text).filter((dir) => context.isDirectory(dir)) : [];
  if (settings && members.length > 0) context.workspaceRoot("gradle", members, lineOf(settings.file, settings.text, /^\s*include\b/, "include") ?? { file: settings.file, key: "include" });

  // Member build scripts count for plugins and test libraries too.
  const all = [...scripts, ...members.flatMap((dir) => ["build.gradle.kts", "build.gradle"].flatMap((name) => {
    const file = `${dir}/${name}`;
    const text = context.read(file);
    return text === undefined ? [] : [{ file, text }];
  }))];
  const find = (pattern: RegExp, key: string): Evidence | undefined => {
    for (const script of all) {
      const hit = lineOf(script.file, script.text, pattern, key);
      if (hit) return hit;
    }
    return undefined;
  };
  context.add({ ecosystem: "gradle", field: "build", value: `${gradle} assemble`, evidence: evidence(found, wrapperEvidence) });
  context.add({ ecosystem: "gradle", field: "test", value: `${gradle} test`, evidence: evidence(found, wrapperEvidence) });
  context.add({ ecosystem: "gradle", field: "testFilter", value: '{test} --tests "{pattern}"', evidence: evidence(found) });
  const detekt = find(/io\.gitlab\.arturbosch\.detekt|\bdetekt\b/, "plugins: detekt");
  const ktlint = find(/org\.jlleitschuh\.gradle\.ktlint|\bktlint\b/, "plugins: ktlint");
  const checkstyle = find(/\bcheckstyle\b/, "plugins: checkstyle");
  const spotless = find(/com\.diffplug\.spotless|\bspotless\b/, "plugins: spotless");
  if (detekt) context.add({ ecosystem: "gradle", field: "lint", value: `${gradle} detekt`, evidence: evidence(detekt, wrapperEvidence) });
  if (ktlint) context.add({ ecosystem: "gradle", field: "lint", value: `${gradle} ktlintCheck`, evidence: evidence(ktlint, wrapperEvidence) });
  if (checkstyle) context.add({ ecosystem: "gradle", field: "lint", value: `${gradle} checkstyleMain`, evidence: evidence(checkstyle, wrapperEvidence) });
  if (spotless) context.add({ ecosystem: "gradle", field: "format", value: `${gradle} spotlessApply`, evidence: evidence(spotless, wrapperEvidence) });
  if (ktlint) context.add({ ecosystem: "gradle", field: "format", value: `${gradle} ktlintFormat`, evidence: evidence(ktlint, wrapperEvidence) });
  const jqwik = find(/net\.jqwik|\bjqwik\b/, "dependencies: jqwik");
  if (jqwik) context.add({ ecosystem: "gradle", field: "propertyTests", value: "jqwik", evidence: evidence(jqwik) });
}

// --- Make ----------------------------------------------------------------------------------

const MAKE_TARGETS = { build: ["build"], test: ["test"], typecheck: ["typecheck", "check"], lint: ["lint"], format: ["format", "fmt"] } as const;

function detectMake(context: Detection): void {
  const file = ["GNUmakefile", "makefile", "Makefile"].find((name) => context.isFile(name));
  if (!file) return;
  const text = context.read(file);
  if (text === undefined) return;
  context.manifest("make", file);
  const targets = new Map<string, number>();
  text.split("\n").forEach((line, index) => {
    // `name:` or `name::` rules, not `X := 1` variables; `.PHONY` and pattern rules don't match.
    const match = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*::?(?!=)/.exec(line);
    if (match?.[1] && !targets.has(match[1])) targets.set(match[1], index + 1);
  });
  for (const field of ["build", "test", "typecheck", "lint", "format"] as const) {
    const target = MAKE_TARGETS[field].find((name) => targets.has(name));
    if (target) context.add({ ecosystem: "make", field, value: `make ${target}`, evidence: evidence({ file, key: `target ${target}`, line: targets.get(target) ?? 1 }) });
  }
  const dev = ["dev", "run", "serve"].find((name) => targets.has(name));
  if (dev) context.add({ ecosystem: "make", field: "dev", value: { command: `make ${dev}` }, evidence: evidence({ file, key: `target ${dev}`, line: targets.get(dev) ?? 1 }) });
}

// -------------------------------------------------------------------------------------------

/** project.json from the first candidate of each field. */
export function proposalOf(candidates: readonly Candidate[]): ProjectFile {
  const draft: { -readonly [K in keyof ProjectFile]: ProjectFile[K] } = { version: 1 };
  for (const field of PROJECT_FIELDS) {
    const candidate = candidates.find((item) => item.field === field);
    if (!candidate) continue;
    switch (candidate.field) {
      case "dev":
        draft.dev = candidate.value;
        break;
      case "propertyTests":
        draft.propertyTests = candidate.value;
        break;
      case "testRelated":
        break;
      default:
        draft[candidate.field] = candidate.value;
    }
  }
  return draft;
}

/** Detect the workspace's project commands from its manifests. Reads files only. */
export function detectProject(workspace: string): ProjectDetection {
  const context = new Detection(workspace);
  detectNode(context);
  detectRust(context);
  detectPython(context);
  detectGo(context);
  detectGradle(context);
  detectMake(context);
  return { manifests: context.manifests, workspaces: context.workspaces, candidates: context.candidates, proposal: proposalOf(context.candidates), problems: context.problems };
}
