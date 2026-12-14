#!/usr/bin/env node
// Fails when any package in package-lock.json has a denied or missing license.
// Usage: node scripts/check-licenses.mjs [path/to/package-lock.json]

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { satisfies } from "./lib/spdx.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * @typedef {{ package: string, version: string, reason: string }} LicenseException
 * @typedef {{ deny: string[], exceptions: LicenseException[] }} LicensePolicy
 * @typedef {{ name: string, version: string, license: string | undefined, path: string }} LockedPackage
 * @typedef {{ name: string, version: string, license: string, path: string, problem: string }} Violation
 */

/**
 * Normalize the many shapes of the `license` field into one SPDX expression.
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function normalizeLicense(value) {
  if (typeof value === "string") return value.trim() || undefined;
  if (Array.isArray(value)) {
    const parts = value.map(normalizeLicense).filter((part) => part !== undefined);
    return parts.length > 0 ? parts.map((part) => `(${part})`).join(" OR ") : undefined;
  }
  if (value && typeof value === "object" && "type" in value && typeof value.type === "string") {
    return normalizeLicense(value.type);
  }
  return undefined;
}

/**
 * List every third-party package recorded in a v2/v3 package-lock.
 * Workspace packages (not under node_modules) are the project's own code and are skipped.
 * @param {{ packages?: Record<string, { name?: string, version?: string, license?: unknown, link?: boolean }> }} lock
 * @returns {LockedPackage[]}
 */
export function lockedPackages(lock) {
  const packages = lock.packages ?? {};
  /** @type {LockedPackage[]} */
  const result = [];
  for (const [path, entry] of Object.entries(packages)) {
    if (!path.includes("node_modules/") || entry.link) continue;
    const name = entry.name ?? path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    result.push({ name, version: entry.version ?? "unknown", license: normalizeLicense(entry.license), path });
  }
  return result;
}

/**
 * Check packages against the policy.
 * @param {LockedPackage[]} packages
 * @param {LicensePolicy} policy
 * @returns {Violation[]}
 */
export function findViolations(packages, policy) {
  const denied = policy.deny.map((pattern) => new RegExp(pattern, "i"));
  const excepted = new Set(policy.exceptions.map((exception) => `${exception.package}@${exception.version}`));
  const isAllowed = (/** @type {string} */ id) => !denied.some((pattern) => pattern.test(id));

  /** @type {Violation[]} */
  const violations = [];
  for (const pkg of packages) {
    if (excepted.has(`${pkg.name}@${pkg.version}`)) continue;
    if (pkg.license === undefined) {
      violations.push({ ...pkg, license: "(none)", problem: "no license declared" });
      continue;
    }
    let allowed;
    try {
      allowed = satisfies(pkg.license, isAllowed);
    } catch (error) {
      violations.push({ ...pkg, license: pkg.license, problem: `unparseable license: ${/** @type {Error} */ (error).message}` });
      continue;
    }
    if (!allowed) violations.push({ ...pkg, license: pkg.license, problem: "license is on the denylist" });
  }
  return violations;
}

function main() {
  const lockPath = resolve(process.argv[2] ?? join(here, "..", "package-lock.json"));
  const policy = /** @type {LicensePolicy} */ (JSON.parse(readFileSync(join(here, "license-policy.json"), "utf8")));
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  const packages = lockedPackages(lock);
  const violations = findViolations(packages, policy);

  if (violations.length === 0) {
    console.log(`License check passed: ${packages.length} packages checked.`);
    return;
  }
  console.error(`License check failed: ${violations.length} of ${packages.length} packages.`);
  for (const violation of violations) {
    console.error(`  ${violation.name}@${violation.version} (${violation.license}): ${violation.problem}`);
  }
  console.error("Replace the dependency, or add a reviewed exception to scripts/license-policy.json.");
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
