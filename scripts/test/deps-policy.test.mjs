import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ageProblem,
  checkDirect,
  checkTransitivePrereleases,
  directDependencies,
  githubRepo,
  isExactVersion,
  isPrerelease,
  versionGroups,
} from "../deps-policy.mjs";

const NOW = Date.parse("2026-09-26T00:00:00Z");
const daysAgo = (days) => new Date(NOW - days * 86_400_000).toISOString();
const config = { exceptions: [], prereleaseTransitive: [] };
const dep = (name, spec, kind = "dependencies") => ({ name, spec, manifest: "package.json", kind });

test("exact pins and pre-releases are recognized", () => {
  for (const good of ["1.2.3", "0.0.18", "4.0.0-beta.83"]) assert.equal(isExactVersion(good), true, good);
  for (const bad of ["^1.2.3", "~1.2.3", "1.2", "latest", ">=1 <2", "github:a/b", "file:../x", "1.2.3 || 2.0.0"]) assert.equal(isExactVersion(bad), false, bad);
  assert.equal(isPrerelease("4.0.0-rc.1"), true);
  assert.equal(isPrerelease("4.0.0"), false);
});

test("0.x versions treat 0.minor as the major", () => {
  assert.deepEqual(versionGroups("0.26.13"), { line: "0.26", major: "0.26" });
  assert.deepEqual(versionGroups("19.2.8"), { line: "19.2", major: "19" });
});

test("the age rule needs a 30-day line and a 60-day major", () => {
  const time = { "5.0.0": daysAgo(90), "5.1.0": daysAgo(40), "5.2.0": daysAgo(10), "6.0.0-rc.1": daysAgo(80), "6.0.0": daysAgo(45), "6.1.0": daysAgo(35) };
  assert.equal(ageProblem("5.1.0", time, NOW), undefined);
  assert.equal(ageProblem("5.2.0", time, NOW), "release line 5.2 is 10 days old (minimum 30)");
  assert.equal(ageProblem("6.1.0", time, NOW), "major 6 is 45 days old (minimum 60)");
});

test("pre-release publishes don't start the age clock", () => {
  const time = { "7.0.0-beta.1": daysAgo(200), "7.0.0": daysAgo(20) };
  assert.equal(ageProblem("7.0.0", time, NOW), "release line 7.0 is 20 days old (minimum 30)");
});

test("GitHub repositories are read from the common repository formats", () => {
  assert.equal(githubRepo("git+https://github.com/colinhacks/zod.git"), "colinhacks/zod");
  assert.equal(githubRepo("git@github.com:fastify/fastify.git"), "fastify/fastify");
  assert.equal(githubRepo("https://github.com/vercel/ai/tree/main/packages/ai"), "vercel/ai");
  assert.equal(githubRepo("github:owner/repo"), "owner/repo");
  assert.equal(githubRepo("owner/repo"), "owner/repo");
  assert.equal(githubRepo("https://gitlab.com/a/b"), undefined);
});

test("direct dependencies are checked against every rule", () => {
  const facts = new Map([
    ["ok", { time: { "1.0.0": daysAgo(100) }, repository: "https://github.com/a/ok" }],
    ["young", { time: { "2.0.0": daysAgo(5) } }],
    ["old-but-deprecated", { time: { "1.0.0": daysAgo(400) }, deprecated: "use something else" }],
    ["archived", { time: { "1.0.0": daysAgo(400) }, repository: "git+https://github.com/a/archived.git" }],
  ]);
  const archived = new Map([["a/archived", true], ["a/ok", false]]);
  const deps = [dep("ok", "1.0.0"), dep("ranged", "^1.0.0"), dep("young", "2.0.0"), dep("old-but-deprecated", "1.0.0"), dep("archived", "1.0.0"), dep("missing", "1.0.0"), dep("ws-local", "workspace:*")];
  const findings = checkDirect(deps, facts, archived, config, NOW).map((f) => `${f.name}:${f.rule}`);
  assert.deepEqual(findings, ["ranged:exact-pin", "young:age", "old-but-deprecated:deprecated", "archived:archived", "missing:registry"]);
});

test("offline mode checks only pins and pre-releases", () => {
  const findings = checkDirect([dep("a", "1.0.0"), dep("b", "^1.0.0"), dep("c", "2.0.0-rc.1")], null, new Map(), config, NOW).map((f) => `${f.name}:${f.rule}`);
  assert.deepEqual(findings, ["b:exact-pin", "c:stable"]);
});

test("an exception covers one rule for one exact version", () => {
  const withException = { ...config, exceptions: [{ package: "young", version: "2.0.0", rule: "age", reason: "security fix" }] };
  const facts = new Map([["young", { time: { "2.0.0": daysAgo(5) } }]]);
  assert.equal(checkDirect([dep("young", "2.0.0")], facts, new Map(), withException, NOW).length, 0);
});

test("pre-release transitive dependencies need a justification", () => {
  const lock = { packages: { "": {}, "node_modules/a": { version: "1.0.0" }, "node_modules/x/node_modules/pty": { version: "1.2.0-beta.15" } } };
  assert.deepEqual(checkTransitivePrereleases(lock, config).map((f) => `${f.name}@${f.version}`), ["pty@1.2.0-beta.15"]);
  const justified = { ...config, prereleaseTransitive: [{ package: "pty", version: "1.2.0-beta.15", reason: "comes with Code-OSS" }] };
  assert.equal(checkTransitivePrereleases(lock, justified).length, 0);
});

test("workspace manifests are included", () => {
  const dir = mkdtempSync(join(tmpdir(), "deps-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ workspaces: ["packages/*"], devDependencies: { a: "1.0.0" } }));
    mkdirSync(join(dir, "packages", "one"), { recursive: true });
    writeFileSync(join(dir, "packages", "one", "package.json"), JSON.stringify({ name: "@x/one", dependencies: { b: "2.0.0", "@x/two": "0.0.0" } }));
    mkdirSync(join(dir, "packages", "two"), { recursive: true });
    writeFileSync(join(dir, "packages", "two", "package.json"), JSON.stringify({ name: "@x/two" }));
    assert.deepEqual(directDependencies(dir).map((d) => `${d.name}@${d.spec}:${d.manifest}`), ["a@1.0.0:package.json", "b@2.0.0:packages/one/package.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
