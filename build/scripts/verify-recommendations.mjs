#!/usr/bin/env node
// Check registry/recommended-extensions.json against open-vsx.org (R1.3): every extension must
// exist, and its namespace must be verified, which closes the namespace-squatting hole.
// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./lib.mjs";

const OPEN_VSX = process.env.MERMAIDE_OPEN_VSX_API ?? "https://open-vsx.org/api";
const registry = JSON.parse(readFileSync(join(repoRoot, "registry", "recommended-extensions.json"), "utf8"));
const problems = [];

async function getJson(url) {
  const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) return { status: response.status };
  return { status: 200, body: await response.json() };
}

const namespaces = new Map();
for (const { id } of registry.extensions) {
  const [namespace, name] = id.split(".");
  if (!namespaces.has(namespace)) namespaces.set(namespace, await getJson(`${OPEN_VSX}/${namespace}`));
  const ns = namespaces.get(namespace);
  if (ns.status !== 200 || ns.body?.verified !== true) problems.push(`${id}: namespace "${namespace}" isn't verified on Open VSX`);
  const extension = await getJson(`${OPEN_VSX}/${namespace}/${name}`);
  if (extension.status !== 200) problems.push(`${id}: not found on Open VSX (HTTP ${extension.status})`);
  else console.log(`ok ${id} ${extension.body.version} (${extension.body.namespaceDisplayName ?? namespace}, verified)`);
}

if (problems.length > 0) {
  console.error(`Recommended-extension check failed:\n  ${problems.join("\n  ")}`);
  process.exitCode = 1;
}
