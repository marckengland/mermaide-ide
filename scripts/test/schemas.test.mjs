import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fileKind, schemaValidator, splitFrontMatter, validateData, validateFile } from "../../schemas/validate.mjs";

const schemaDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "v1");
const ok = (file, text) => assert.deepEqual(validateFile(text, file).errors, [], file);
const bad = (file, text, pattern) => {
  const result = validateFile(text, file);
  assert.equal(result.valid, false, `${file} should be invalid`);
  if (pattern) assert.match(result.errors.join("\n"), pattern);
};
const md = (frontMatter, body = "Body.\n") => `---\n${frontMatter}\n---\n${body}`;

test("every schema compiles in strict mode (except the conditional-required lint) and has a v1 URN id", () => {
  const names = readdirSync(schemaDir).filter((f) => f.endsWith(".schema.json"));
  assert.ok(names.length >= 15);
  for (const file of names) {
    const schema = JSON.parse(readFileSync(join(schemaDir, file), "utf8"));
    assert.equal(schema.$id, `urn:mermaide:schema:v1:${file.replace(".schema.json", "")}`);
    if (file !== "defs.schema.json") assert.equal(typeof schemaValidator(/** @type {any} */ (file.replace(".schema.json", ""))), "function");
  }
});

test("paths map to the right schema", () => {
  const cases = {
    "steering/tech.md": "steering", "hooks/lint.json": "hooks", "agents/reviewer.md": "agent",
    "skills/tdd/SKILL.md": "skill", "pearls/terraform/skills/plan/SKILL.md": "skill", "commands/fix.md": "command",
    "pearls/terraform/PEARL.md": "pearl", "pearls/terraform/mcp.json": "mcp", "pearls/terraform/mermaide-package.json": "package",
    "settings/mcp.json": "mcp", "permissions.yaml": "permissions", "models.yaml": "models", "connectors.yaml": "connectors",
    "specs/login/spec.json": "spec", "project.json": "project", "lock.json": "lock",
  };
  for (const [path, schema] of Object.entries(cases)) assert.equal(fileKind(path)?.schema, schema, path);
  assert.equal(fileKind("specs/login/tasks.md"), undefined);
  assert.equal(fileKind("data/telemetry.db"), undefined);
});

test("steering: no front-matter is always; fileMatch and auto need their fields", () => {
  ok("steering/a.md", "# Just text\n");
  ok("steering/b.md", md('inclusion: fileMatch\nfileMatchPattern: ["**/*.ts", "**/*.tsx"]'));
  ok("steering/c.md", md("inclusion: auto\nname: api\ndescription: API conventions"));
  bad("steering/d.md", md("inclusion: fileMatch"), /fileMatchPattern/);
  bad("steering/e.md", md("inclusion: auto\nname: x"), /description/);
  bad("steering/f.md", md("inclusion: sometimes"), /always, fileMatch, manual, auto/);
});

test("hooks: the Kiro v1 format validates, bad triggers and actions don't", () => {
  ok("hooks/a.json", JSON.stringify({ version: "v1", hooks: [{ name: "Lint on save", trigger: "PostFileSave", matcher: "\\.(ts|tsx)$", action: { type: "command", command: "npm run lint" } }] }));
  ok("hooks/b.json", JSON.stringify({ version: "v1", hooks: [{ name: "Review", trigger: "PreToolUse", matcher: "write", action: { type: "agent", prompt: "Check it" } }] }));
  bad("hooks/c.json", JSON.stringify({ version: "v1", hooks: [{ name: "x", trigger: "OnSave", action: { type: "command", command: "x" } }] }), /allowed values|must be equal to one of/);
  bad("hooks/d.json", JSON.stringify({ version: "v1", hooks: [{ name: "x", trigger: "Stop", action: { type: "command", prompt: "x" } }] }));
  bad("hooks/e.json", JSON.stringify({ version: "v2", hooks: [] }));
});

test("agents: tool tags and roles are checked", () => {
  ok("agents/reviewer.md", md("name: reviewer\ndescription: Reviews diffs\ntools: [read, shell, 'mcp:gortex']\nrole: review\nmodel: null\npermissions:\n  - { kind: shell, pattern: 'git diff*', decision: allow }"));
  bad("agents/x.md", md("name: Reviewer Bot\ndescription: x"), /pattern/);
  bad("agents/y.md", md("name: y\ndescription: x\ntools: [browse]"));
  bad("agents/z.md", "No front-matter here.", /missing YAML front-matter/);
});

test("skills: the open format validates, including unknown keys; bad names fail", () => {
  ok("skills/tdd/SKILL.md", md("name: tdd\ndescription: Use for regression tests when fixing bugs.\ndisable-model-invocation: true\nmetadata: { homepage: x }\ncustom-key: allowed"));
  ok("skills/ts/SKILL.md", md('name: ts\ndescription: TypeScript practices.\npaths: ["**/*.ts"]'));
  bad("skills/bot/SKILL.md", md("name: Make Bot UI\ndescription: Builds a bot UI."), /pattern/);
  bad("skills/long/SKILL.md", md(`name: long\ndescription: ${"x".repeat(1025)}`), /1024/);
});

test("pearls, packages, and commands", () => {
  ok("pearls/tf/PEARL.md", md("name: tf\ndisplayName: Terraform\ndescription: Terraform plans\nkeywords: [terraform, iac]\npearlVersion: 1.2.0"));
  bad("pearls/tf/PEARL.md", md("name: tf\ndescription: x"), /keywords/);
  const pkg = { name: "acme-terraform", publisher: "acme", version: "1.4.0", type: "pearl", license: "Apache-2.0", engines: { mermaide: ">=1.0.0 <2", extensionApi: "1" }, capabilities: { network: ["registry.terraform.io"], secrets: ["TF_TOKEN"] } };
  ok("mermaide-package.json", JSON.stringify(pkg));
  bad("mermaide-package.json", JSON.stringify({ ...pkg, type: "plugin" }), /main/);
  bad("mermaide-package.json", JSON.stringify({ ...pkg, version: "1.4" }), /pattern/);
  bad("mermaide-package.json", JSON.stringify({ ...pkg, capabilities: { secrets: ["tf_token"] } }));
  ok("commands/fix.md", md("description: Fix the selected issue\nrole: backend"));
  bad("commands/x.md", md("agent: reviewer"), /description/);
});

test("MCP: Kiro's mcp.json validates; a server needs exactly one of command or url", () => {
  ok("settings/mcp.json", JSON.stringify({ mcpServers: { github: { command: "npx", args: ["-y", "x"], env: { A: "b" }, disabled: false, autoApprove: ["list_issues"] }, docs: { url: "https://example.com/mcp", headers: { Authorization: "Bearer $env:TOKEN" } } } }));
  bad("settings/mcp.json", JSON.stringify({ mcpServers: { both: { command: "x", url: "https://example.com" } } }));
  bad("settings/mcp.json", JSON.stringify({ mcpServers: { neither: { args: [] } } }));
});

test("permissions, models, and connectors YAML", () => {
  ok("permissions.yaml", "version: 1\ndefaults: { read: allow, write: ask, shell: ask }\nrules:\n  - { kind: shell, pattern: 'git status*', decision: allow }\n  - { kind: read, pattern: '**/.env*', decision: deny }\n");
  bad("permissions.yaml", "version: 1\nrules:\n  - { kind: shell, pattern: 'rm *', decision: maybe }\n");
  bad("permissions.yaml", "rules: []\n", /version/);
  // Codex-style prefix rules with examples (task 3.6); a prefix is for shell rules only, instead of a pattern.
  ok("permissions.yaml", "version: 1\nrules:\n  - { kind: shell, prefix: [git, [status, log]], decision: allow, match: ['git status'], notMatch: ['git push'] }\n");
  bad("permissions.yaml", "version: 1\nrules:\n  - { kind: read, prefix: [cat], decision: allow }\n");
  bad("permissions.yaml", "version: 1\nrules:\n  - { kind: shell, pattern: 'ls *', prefix: [ls], decision: allow }\n");
  ok("models.yaml", [
    "version: 1",
    "models:",
    "  deepseek/deepseek-v4-pro:",
    "    price: { input: 0.66, output: 1.98, cacheRead: 0.066 }",
    "    schedule: [{ tz: Asia/Shanghai, from: '08:30', to: '00:30', multiplier: 2.0 }]",
    "    capabilities: { tools: true, reasoning: [low, high] }",
    "    training: { status: allowed, termsUrl: 'https://example.com/license' }",
    "  x-ai/grok-4.6:",
    "    price: { input: 2, output: 6 }",
    "    cliffs: [{ aboveInputTokens: 200000, scope: request, input: 4, output: 12 }]",
    "roles:",
    "  backend: [deepseek/deepseek-v4-pro, x-ai/grok-4.6]",
    "roleGlobs:",
    "  frontend: ['**/*.tsx']",
    "routing: { auto: false, escalateAfterFailures: 2 }",
    "",
  ].join("\n"));
  bad("models.yaml", "version: 1\nroles:\n  backend: [claude-sonnet-5]\n", /pattern/);
  bad("models.yaml", "version: 1\nmodels:\n  a/b:\n    training: { status: maybe }\n");
  bad("models.yaml", "version: 1\nmodels:\n  a/b:\n    schedule: [{ tz: UTC, from: '25:00', to: '01:00', multiplier: 1 }]\n");
  ok("connectors.yaml", "version: 1\nconnectors:\n  kiro: { mode: read }\n  claude: { mode: off }\npriority: [kiro, claude]\n");
  bad("connectors.yaml", "version: 1\nconnectors:\n  vscode: { mode: read }\n");
});

test("spec, project, and lock JSON", () => {
  const sha = "a".repeat(64);
  ok("specs/login/spec.json", JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: { requirements: { sha256: sha, at: "2026-09-26T10:00:00Z" }, design: null }, runs: { "1.1": [{ sessionId: "s1", executor: "external:claude-code", model: "anthropic/claude-sonnet-5", role: "backend", attempts: 2, costUsd: 0.41, verification: "passed", at: "2026-09-26T11:00:00Z" }], "2.4b": [] } }));
  for (const workflow of ["design-first", "quick", "bugfix", "plan"]) ok("specs/login/spec.json", JSON.stringify({ version: 1, workflow, phase: "design", approvals: { bugfix: null, plan: { sha256: sha, at: "2026-09-26T10:00:00Z" } } }));
  bad("specs/login/spec.json", JSON.stringify({ version: 1, workflow: "feature", phase: "requirements", approvals: {} }));
  bad("specs/login/spec.json", JSON.stringify({ version: 1, workflow: "requirements-first", phase: "coding", approvals: {} }));
  bad("specs/login/spec.json", JSON.stringify({ version: 1, workflow: "requirements-first", phase: "tasks", approvals: { requirements: { sha256: "short", at: "2026-09-26T10:00:00Z" } } }));
  bad("specs/login/spec.json", JSON.stringify({ version: 1, workflow: "requirements-first", phase: "tasks", approvals: {}, runs: { "task-1": [] } }));
  ok("project.json", JSON.stringify({ build: "npm run build", test: "npm test --", testFilter: '{test} -t "{pattern}"', dev: { command: "npm run dev", port: 5173, ready: "Local:" } }));
  bad("project.json", JSON.stringify({ dev: { port: 5173 } }), /command/);
  ok("lock.json", JSON.stringify({ version: 1, items: [{ id: "skill:tdd", kind: "skill", source: "registry:tdd@1.0.0", files: { "SKILL.md": sha } }] }));
  bad("lock.json", JSON.stringify({ version: 1, items: [{ id: "x", kind: "skill", source: "y", files: { "SKILL.md": "not-a-hash" } }] }));
});

test("front-matter splitting handles BOMs, CRLF, and missing front-matter", () => {
  assert.equal(splitFrontMatter("\uFEFF---\r\na: 1\r\n---\r\nbody").frontMatter, "a: 1");
  assert.equal(splitFrontMatter("no front-matter").frontMatter, undefined);
  assert.deepEqual(validateData("steering", { inclusion: "manual" }), []);
});
test("prompt-manifest: the repo's prompts/manifest.yaml validates, and broken manifests don't (R18)", async () => {
  const { parse } = await import("yaml");
  const manifest = parse(readFileSync(join(schemaDir, "..", "..", "prompts", "manifest.yaml"), "utf8"));
  assert.deepEqual(validateData("prompt-manifest", manifest), []);
  const module = { id: "workflows/x", version: 1, agent: "x", source: "Mermaide", license: "Apache-2.0" };
  const base = { version: 1, families: [{ id: "anthropic", providers: ["anthropic"] }], modules: [module], agents: { x: ["workflows/x"] } };
  assert.deepEqual(validateData("prompt-manifest", base), []);
  assert.match(validateData("prompt-manifest", { ...base, modules: [{ ...module, license: "GPL-3.0" }] }).join("\n"), /license/);
  assert.match(validateData("prompt-manifest", { ...base, modules: [{ ...module, source: undefined }] }).join("\n"), /source/);
  assert.notDeepEqual(validateData("prompt-manifest", { ...base, modules: [{ ...module, id: "variants/anthropic/workflows/x" }] }), []);
  assert.notDeepEqual(validateData("prompt-manifest", { ...base, modules: [{ ...module, variants: ["Anthropic"] }] }), []);
  assert.notDeepEqual(validateData("prompt-manifest", { ...base, version: 2 }), []);
  assert.notDeepEqual(validateData("prompt-manifest", { ...base, agents: { x: [] } }), []);
});
