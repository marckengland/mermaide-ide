// Workflows parse and retain the manual policy, except the explicitly approved credential-free
// security scenario PR/nightly job. Local verification remains scripts/check.mjs and pre-push.
// Every workflow still runs by hand (workflow_dispatch).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".github", "workflows");
const sources = Object.fromEntries(
  readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => [name, readFileSync(join(dir, name), "utf8")]),
);
const workflows = Object.fromEntries(Object.entries(sources).map(([name, text]) => [name, parse(text, { strict: true, uniqueKeys: true })]));
const DISPATCH_ALL = "github.event_name == 'workflow_dispatch' && inputs.platforms == 'all'";

test("every workflow parses and has a trigger and jobs that each say where they run", () => {
  assert.ok(Object.keys(workflows).length >= 4);
  for (const [name, workflow] of Object.entries(workflows)) {
    assert.equal(typeof workflow.name, "string", name);
    assert.ok(workflow.on && typeof workflow.on === "object", `${name} has no trigger`);
    for (const [id, job] of Object.entries(workflow.jobs)) assert.ok(job["runs-on"], `${name}: ${id} has no runs-on`);
  }
});

test("only the approved security scenarios workflow starts automatically", () => {
  for (const [name, workflow] of Object.entries(workflows)) {
    if (name === "security-scenarios.yml") {
      assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch", "pull_request", "schedule"]);
      assert.deepEqual(workflow.on.pull_request.paths, ["core/packages/**", "extensions/mermaide/src/**", "prompts/**", "catalog/presets/**", "evals/security/**", "package.json", "package-lock.json", ".github/workflows/security-scenarios.yml"]);
      assert.deepEqual(workflow.on.schedule, [{ cron: "17 18 * * *" }]);
      assert.deepEqual(workflow.permissions, { contents: "read" });
    } else if (name === "acp-conformance.yml") {
      assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch", "schedule"]);
      assert.deepEqual(workflow.on.schedule, [{ cron: "31 18 * * *" }]);
      assert.deepEqual(workflow.permissions, { contents: "read" });
    } else assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"], `${name} starts a job on its own`);
  }
});

test("every workflow documents its approved trigger policy and names the local checks", () => {
  for (const [name, text] of Object.entries(sources)) {
    const header = text.slice(0, text.search(/^on:/m));
    if (name === "security-scenarios.yml") assert.match(header, /Automatic security scenario triggers are enabled as the approved R51.3 exception/, name);
    else if (name === "acp-conformance.yml") assert.match(header, /Automatic ACP conformance triggers are enabled as the approved task 12.2 exception/, name);
    else assert.match(header, /Automatic triggers are off until v1 or until Actions has budget/, name);
    assert.match(header, /npm run check:full/, name);
    assert.match(header, /npm run check:linux/, name);
    assert.match(header, /npm run check:windows/, name);
  }
});

test("a manual CI run picks its Core OSes with `platforms`", () => {
  const ci = workflows["ci.yml"];
  assert.deepEqual(ci.on, { workflow_dispatch: { inputs: { platforms: { description: ci.on.workflow_dispatch.inputs.platforms.description, type: "choice", default: "all", options: ["all", "windows", "linux", "macos", "windows-git", "windows-bundle", "windows-privacy", "linux-marketplace"] } } } });
  // Only the Core job runs for a single platform, so nothing it could depend on is skipped.
  for (const [id, job] of Object.entries(ci.jobs)) {
    if (id === "core") continue;
    assert.equal(job.if, DISPATCH_ALL, `ci.yml: ${id} would run on a single-platform run`);
  }
  const core = ci.jobs.core;
  assert.equal(core.needs, undefined);
  assert.equal(core.if, undefined);
  const os = core.strategy.matrix.os;
  assert.doesNotMatch(os, /'push'/);
  const table = JSON.parse(/fromJSON\('(\{.*\})'\)\[inputs\.platforms\]/.exec(os)?.[1] ?? "{}");
  assert.deepEqual(table, { all: ["ubuntu-24.04", "macos-15", "windows-2025"], windows: ["windows-2025"], linux: ["ubuntu-24.04"], macos: ["macos-15"], "windows-git": ["windows-2025"], "windows-bundle": ["windows-2025"], "windows-privacy": ["windows-2025"], "linux-marketplace": ["ubuntu-24.04"] });
  assert.match(core.steps.find(step => step.name === "Test (macOS, Windows)").if, /inputs\.platforms != 'windows-bundle'/);
  assert.match(core.steps.find(step => step.name === "Test (macOS, Windows)").run, /runner\.os == 'Windows' && 'npm run test:core -- --maxWorkers=1' \|\| 'npm run test:core'/);
  const nativeGit = core.steps.find(step => step.name === "Native Windows x64 Git for the full Core suite");
  assert.match(nativeGit.run, /RUNNER_ARCH -ne 'X64'/);
  assert.match(nativeGit.run, /windows-native-git\.ps1 -PublishPath/);
  assert.equal(core.steps.find(step => step.id === "core-bundle").run, "npm run build:core");
  const extension = core.steps.find(step => step.name === "Extension and webview license coverage");
  assert.equal(extension.run, "npm run build:extension");
  assert.match(extension.if, /failure\(\) && inputs\.platforms == 'windows-bundle' && steps\.core-bundle\.outcome == 'failure'/);
});

test("Build IDE can dispatch single Windows startup and full smoke jobs while all platforms remain the default", () => {
  const workflow = workflows["build-ide.yml"];
  const input = workflow.on.workflow_dispatch.inputs.platforms;
  assert.equal(input.default, "all");
  assert.deepEqual(input.options, ["all", "windows-x64", "windows-x64-full"]);
  const build = workflow.jobs.build;
  const [windows, all] = [...build.strategy.matrix.include.matchAll(/'(\[\{.*?\}\])'/g)].map(([, matrix]) => JSON.parse(matrix));
  assert.deepEqual(windows, [{ name: "Windows x64", os: "windows-2022" }]);
  assert.match(build.strategy.matrix.include, /\(inputs\.platforms == 'windows-x64' \|\| inputs\.platforms == 'windows-x64-full'\)/);
  assert.deepEqual(all.map(({ os }) => os), ["macos-15", "ubuntu-24.04", "windows-2022"]);
  const smoke = build.steps.find(step => step.run === "node build/scripts/verify-build.mjs --startup-smoke");
  assert.equal(smoke.if, "inputs.platforms == 'windows-x64'");
  assert.equal(build.steps.find(step => step.run === "node build/scripts/verify-build.mjs").if, "runner.os != 'Linux' && inputs.platforms != 'windows-x64'");
  const nativeGit = build.steps.find(step => step.name === "Native Windows x64 Git for the full smoke");
  assert.equal(nativeGit.if, "inputs.platforms == 'windows-x64-full'");
  assert.match(nativeGit.run, /windows-native-git\.ps1 -PublishPath/);
});

test("Build IDE can dispatch the full Linux x64 package gate on its own", () => {
  const workflow = workflows["build-ide.yml"];
  const { type, default: defaultValue } = workflow.on.workflow_dispatch.inputs.linux_only;
  assert.equal(type, "boolean");
  assert.equal(defaultValue, false);
  const matrix = workflow.jobs.build.strategy.matrix.include;
  const linuxOnly = /\|\| !inputs\.linux_only && '\[.*?\]' \|\| '(\[.*?\])'/.exec(matrix)?.[1];
  assert.deepEqual(JSON.parse(linuxOnly), [{ name: "Linux x64", os: "ubuntu-24.04" }]);
  const steps = workflow.jobs.build.steps;
  const verify = steps.find((step) => step.if === "runner.os == 'Linux'" && step.run?.includes("verify-linux.sh"));
  assert.match(verify.run, /bash build\/scripts\/verify-linux\.sh\s*$/);
  const fixture = readFileSync(new URL("../../build/scripts/verify-linux.sh", import.meta.url), "utf8");
  assert.match(fixture, /smoke xvfb-run -a node build\/scripts\/verify-build\.mjs\s*$/m);
  assert.ok(steps.indexOf(verify) < steps.findIndex((step) => step.name === "Package"));
});
