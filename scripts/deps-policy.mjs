#!/usr/bin/env node
// Dependency policy (Requirement 46). Checks every direct dependency in the
// workspace package.json files, and lists pre-release transitive dependencies.
//
// Rules for direct dependencies:
//   - exact version pin (no ^, ~, ranges, tags, git or file URLs)
//   - stable version (no pre-release suffix such as -beta or -rc)
//   - release line (major.minor) at least 30 days old, major at least 60 days old
//     (for 0.x versions, 0.minor counts as the major)
//   - not deprecated on npm
//   - source repository not archived (GitHub repositories only)
// Pre-release transitive dependencies must each have a justification.
//
// Usage: node scripts/deps-policy.mjs [--offline] [--root <dir>]
//   --offline  only check pins and pre-releases (no registry or GitHub calls)
//   --root     check another directory's manifests (default: this repository)

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const rootFlag = process.argv.indexOf("--root");
const root = rootFlag > 0 && process.argv[rootFlag + 1] ? resolve(process.argv[rootFlag + 1]) : join(here, "..");

export const LINE_MIN_DAYS = 30;
export const MAJOR_MIN_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * @typedef {{ package: string, version: string, rule: string, reason: string }} PolicyException
 * @typedef {{ exceptions: PolicyException[], prereleaseTransitive: { package: string, version: string, reason: string }[] }} PolicyConfig
 * @typedef {{ name: string, spec: string, manifest: string, kind: string }} DirectDependency
 * @typedef {{ time: Record<string, string>, deprecated?: string, repository?: string }} PackageFacts
 * @typedef {{ name: string, version: string, manifest: string, rule: string, detail: string }} Finding
 */

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** @param {string} version */
export const isExactVersion = (version) => EXACT_VERSION.test(version);

/** @param {string} version */
export const isPrerelease = (version) => /^\d+\.\d+\.\d+-/.test(version);

/**
 * The release line and the "major" used by the age rule.
 * @param {string} version
 * @returns {{ line: string, major: string }}
 */
export function versionGroups(version) {
  const [major = "0", minor = "0"] = version.split(/[.+-]/);
  const line = `${major}.${minor}`;
  return { line, major: major === "0" ? line : major };
}

/**
 * First publish time of any stable version in a group.
 * @param {Record<string, string>} time npm "time" map
 * @param {(version: string) => boolean} inGroup
 * @returns {number | undefined}
 */
function firstStablePublish(time, inGroup) {
  let first;
  for (const [version, published] of Object.entries(time)) {
    if (!isExactVersion(version) || isPrerelease(version) || !inGroup(version)) continue;
    const at = Date.parse(published);
    if (!Number.isNaN(at) && (first === undefined || at < first)) first = at;
  }
  return first;
}

/**
 * Check one pinned version against the age rule.
 * @param {string} version
 * @param {Record<string, string>} time
 * @param {number} now
 * @returns {string | undefined} a problem, or undefined when old enough
 */
export function ageProblem(version, time, now) {
  const { line, major } = versionGroups(version);
  const lineStart = firstStablePublish(time, (v) => versionGroups(v).line === line);
  const majorStart = firstStablePublish(time, (v) => versionGroups(v).major === major);
  if (lineStart === undefined || majorStart === undefined) return `no publish date found for ${version}`;
  const lineDays = Math.floor((now - lineStart) / DAY_MS);
  const majorDays = Math.floor((now - majorStart) / DAY_MS);
  if (lineDays < LINE_MIN_DAYS) return `release line ${line} is ${lineDays} days old (minimum ${LINE_MIN_DAYS})`;
  if (majorDays < MAJOR_MIN_DAYS) return `major ${major} is ${majorDays} days old (minimum ${MAJOR_MIN_DAYS})`;
  return undefined;
}

/**
 * Find the GitHub "owner/repo" in an npm repository field.
 * @param {string | undefined} repository
 * @returns {string | undefined}
 */
export function githubRepo(repository) {
  if (!repository) return undefined;
  const match = /github\.com[/:]([^/]+)\/([^/#?]+?)(?:\.git)?(?:[/#?].*)?$/i.exec(repository) ?? /^github:([^/]+)\/([^/#]+)$/i.exec(repository);
  if (!match) return /^([\w.-]+)\/([\w.-]+)$/.test(repository) ? repository : undefined;
  return `${match[1]}/${match[2]}`;
}

/**
 * Collect third-party direct dependencies from the root and workspace manifests.
 * References to the repository's own workspace packages are skipped.
 * @param {string} dir repository root
 * @returns {DirectDependency[]}
 */
export function directDependencies(dir) {
  const manifests = [join(dir, "package.json")];
  const rootManifest = JSON.parse(readFileSync(manifests[0], "utf8"));
  for (const pattern of rootManifest.workspaces ?? []) {
    const base = join(dir, pattern.replace(/\/\*$/, ""));
    if (!pattern.endsWith("/*")) {
      const manifest = join(base, "package.json");
      if (existsSync(manifest)) manifests.push(manifest);
      continue;
    }
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      const manifest = join(base, entry.name, "package.json");
      if (entry.isDirectory() && existsSync(manifest)) manifests.push(manifest);
    }
  }
  const workspaceNames = new Set(
    manifests.slice(1).map((manifest) => JSON.parse(readFileSync(manifest, "utf8")).name).filter(Boolean),
  );
  /** @type {DirectDependency[]} */
  const deps = [];
  for (const manifest of manifests) {
    const json = JSON.parse(readFileSync(manifest, "utf8"));
    for (const kind of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      for (const [name, spec] of Object.entries(json[kind] ?? {})) {
        if (workspaceNames.has(name)) continue;
        deps.push({ name, spec: String(spec), manifest: manifest.slice(dir.length + 1), kind });
      }
    }
  }
  return deps;
}

/**
 * Check direct dependencies. `facts` is null in offline mode.
 * @param {DirectDependency[]} deps
 * @param {Map<string, PackageFacts> | null} facts
 * @param {Map<string, boolean>} archived "owner/repo" -> archived
 * @param {PolicyConfig} config
 * @param {number} now
 * @returns {Finding[]}
 */
export function checkDirect(deps, facts, archived, config, now) {
  const excepted = (/** @type {DirectDependency} */ dep, /** @type {string} */ rule) =>
    config.exceptions.some((e) => e.package === dep.name && e.version === dep.spec && e.rule === rule);
  /** @type {Finding[]} */
  const findings = [];
  const add = (/** @type {DirectDependency} */ dep, /** @type {string} */ rule, /** @type {string} */ detail) => {
    if (!excepted(dep, rule)) findings.push({ name: dep.name, version: dep.spec, manifest: dep.manifest, rule, detail });
  };

  for (const dep of deps) {
    if (dep.spec.startsWith("workspace:") || dep.spec === "*" && dep.kind === "peerDependencies") continue;
    if (!isExactVersion(dep.spec)) {
      add(dep, "exact-pin", `"${dep.spec}" is not an exact version`);
      continue;
    }
    if (isPrerelease(dep.spec)) add(dep, "stable", `${dep.spec} is a pre-release`);
    if (!facts) continue;
    const info = facts.get(dep.name);
    if (!info) {
      add(dep, "registry", "not found on the npm registry");
      continue;
    }
    if (!(dep.spec in info.time)) add(dep, "registry", `version ${dep.spec} is not published`);
    const age = ageProblem(dep.spec, info.time, now);
    if (age) add(dep, "age", age);
    if (info.deprecated) add(dep, "deprecated", info.deprecated);
    const repo = githubRepo(info.repository);
    if (repo && archived.get(repo)) add(dep, "archived", `source repository ${repo} is archived`);
  }
  return findings;
}

/**
 * List pre-release packages anywhere in the lockfile that have no justification.
 * @param {{ packages?: Record<string, { version?: string, name?: string, link?: boolean }> }} lock
 * @param {PolicyConfig} config
 * @returns {Finding[]}
 */
export function checkTransitivePrereleases(lock, config) {
  /** @type {Finding[]} */
  const findings = [];
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (!path.includes("node_modules/") || entry.link || !entry.version || !isPrerelease(entry.version)) continue;
    const name = entry.name ?? path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    const justified = config.prereleaseTransitive.some((p) => p.package === name && p.version === entry.version);
    if (!justified) findings.push({ name, version: entry.version, manifest: "package-lock.json", rule: "prerelease-transitive", detail: "pre-release transitive dependency without a justification" });
  }
  return findings;
}

/**
 * Fetch npm registry facts for a package.
 * @param {string} name
 * @returns {Promise<PackageFacts | undefined>}
 */
async function fetchNpmFacts(name) {
  const response = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2F")}`, { headers: { accept: "application/json" } });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`npm registry returned ${response.status} for ${name}`);
  const doc = await response.json();
  const latest = doc["dist-tags"]?.latest;
  const repository = typeof doc.repository === "string" ? doc.repository : doc.repository?.url;
  return { time: doc.time ?? {}, deprecated: doc.versions?.[latest]?.deprecated, repository };
}

/**
 * Ask GitHub whether a repository is archived.
 * @param {string} repo
 * @returns {Promise<boolean>}
 */
async function fetchArchived(repo) {
  const headers = { accept: "application/vnd.github+json", "user-agent": "mermaide-deps-policy" };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(`https://api.github.com/repos/${repo}`, { headers });
  if (!response.ok) return false;
  return Boolean((await response.json()).archived);
}

/** @param {Finding[]} findings @param {string} title */
function report(findings, title) {
  console.error(`${title}: ${findings.length} problem(s).`);
  for (const f of findings) console.error(`  [${f.rule}] ${f.name}@${f.version} (${f.manifest}): ${f.detail}`);
}

async function main() {
  const offline = process.argv.includes("--offline");
  const config = /** @type {PolicyConfig} */ (JSON.parse(readFileSync(join(here, "deps-policy.json"), "utf8")));
  const deps = directDependencies(root);
  const lockPath = join(root, "package-lock.json");
  const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, "utf8")) : {};

  /** @type {Map<string, PackageFacts> | null} */
  let facts = null;
  /** @type {Map<string, boolean>} */
  const archived = new Map();
  if (!offline) {
    facts = new Map();
    const names = [...new Set(deps.filter((d) => isExactVersion(d.spec)).map((d) => d.name))];
    for (const name of names) {
      const info = await fetchNpmFacts(name);
      if (info) facts.set(name, info);
    }
    const repos = [...new Set([...facts.values()].map((f) => githubRepo(f.repository)).filter((r) => r !== undefined))];
    for (const repo of repos) archived.set(repo, await fetchArchived(repo));
  }

  const findings = [...checkDirect(deps, facts, archived, config, Date.now()), ...checkTransitivePrereleases(lock, config)];
  if (findings.length === 0) {
    console.log(`Dependency policy passed: ${deps.length} direct dependencies checked${offline ? " (offline: pins and pre-releases only)" : ""}.`);
    return;
  }
  report(findings, "Dependency policy failed");
  console.error("Fix the dependency, or add a reviewed exception to scripts/deps-policy.json.");
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
