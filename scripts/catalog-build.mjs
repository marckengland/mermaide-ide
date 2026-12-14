#!/usr/bin/env node
// Build the published model catalog (task 2.3): validate every catalog/models/*.yaml against
// schemas/v1/models.schema.json, merge them into catalog/dist/catalog.json, and sign it with
// Ed25519 when MERMAIDE_CATALOG_SIGNING_KEY (a PEM private key) is set. The build bundles the
// JSON into each release. Publishing it with its .sig to a feed URL waits on a Mermaide domain
// (no workflow publishes it yet).
//
// Usage: node scripts/catalog-build.mjs [--check]
//        node scripts/catalog-build.mjs --keygen <private-key-output.pem>
//          writes a new key pair: the private key to the given path (keep it secret, for
//          example as a CI secret) and the public key to catalog/keys/<date>.pub.pem.
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { schemaValidator } from "../schemas/validate.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const modelsDir = join(root, "catalog", "models");
const outDir = join(root, "catalog", "dist");
const presetsDir = join(root, "catalog", "presets");

/**
 * Price cliffs must never lower a rate, from the base price up through each higher cliff.
 * Otherwise a longer request could cost less than a shorter one, and Mermaide's cost math
 * promises cost never goes down as tokens go up (design: "Properties checked with fast-check").
 * Rates are resolved the way the Core does it (packages/catalog/src/pricing.ts applyCliff).
 * @param {{ price?: Record<string, number>, cliffs?: Record<string, number>[] }} model
 * @returns {string[]}
 */
export function cliffProblems(model) {
  const cliffs = [...(model.cliffs ?? [])].sort((a, b) => a.aboveInputTokens - b.aboveInputTokens);
  if (cliffs.length === 0) return [];
  const price = model.price;
  if (!price) return ["has price cliffs but no base price"];
  const problems = [];
  let previous = { label: "the base price", input: price.input, output: price.output, cacheRead: price.cacheRead };
  for (const cliff of cliffs) {
    const input = cliff.input ?? price.input * (cliff.inputMultiplier ?? 1);
    const output = cliff.output ?? price.output * (cliff.outputMultiplier ?? 1);
    const cacheRead = cliff.cacheRead ?? (price.cacheRead === undefined ? undefined : price.cacheRead * (price.input === 0 ? 1 : input / price.input));
    const current = { label: `the cliff above ${cliff.aboveInputTokens} tokens`, input, output, cacheRead };
    for (const rate of ["input", "output", "cacheRead"]) {
      if (current[rate] !== undefined && previous[rate] !== undefined && current[rate] < previous[rate]) {
        problems.push(`${current.label} lowers the ${rate} rate (${previous[rate]} in ${previous.label}, ${current[rate]} above it)`);
      }
    }
    previous = current;
  }
  return problems;
}

/**
 * Role presets (design: "Presets"): each catalog/presets/<id>.yaml is a models.yaml with only
 * `roles`. Its label and summary come from its leading comment lines (the first line is
 * "<Label>: <summary>"). Every model it names must be in the catalog.
 * @param {{ name: string, text: string }[]} files
 * @param {{ models: Record<string, unknown> }} catalog
 */
export function buildPresets(files, catalog) {
  const validate = schemaValidator("models");
  const problems = [];
  const presets = [];
  for (const { name, text } of files) {
    const id = name.replace(/\.yaml$/, "");
    const data = parseYaml(text);
    if (!validate(data)) {
      problems.push(`${name}: ${validate.errors.map((error) => `${error.instancePath || "/"} ${error.message}`).join("; ")}`);
      continue;
    }
    const extra = Object.keys(data).filter((key) => key !== "version" && key !== "roles");
    if (extra.length > 0) problems.push(`${name}: a preset holds only roles (found ${extra.join(", ")})`);
    if (!data.roles?.default) problems.push(`${name}: a preset needs a default role`);
    for (const [role, chain] of Object.entries(data.roles ?? {})) {
      for (const model of chain) if (!catalog.models[model]) problems.push(`${name}: role ${role} names ${model}, which isn't in the catalog`);
    }
    const heading = /^#\s*([^:\n]+):\s*(.+)$/m.exec(text);
    if (!heading) problems.push(`${name}: the first comment line must be "<Label>: <summary>"`);
    const summary = heading?.[2]?.trim() ?? "";
    presets.push({ id, label: heading?.[1]?.trim() ?? id, summary: summary.charAt(0).toUpperCase() + summary.slice(1), roles: data.roles ?? {} });
  }
  return { presets, problems };
}

/** Merge provider files; a model or provider defined twice is an error, not a silent override. */
export function mergeCatalog(files) {
  const providers = {};
  const models = {};
  const problems = [];
  const validate = schemaValidator("models");
  for (const { name, data } of files) {
    if (!validate(data)) {
      problems.push(`${name}: ${validate.errors.map((error) => `${error.instancePath || "/"} ${error.message}`).join("; ")}`);
      continue;
    }
    for (const [id, info] of Object.entries(data.providers ?? {})) {
      if (providers[id]) problems.push(`${name}: provider ${id} is already defined`);
      providers[id] = info;
    }
    for (const [id, model] of Object.entries(data.models ?? {})) {
      if (models[id]) problems.push(`${name}: model ${id} is already defined`);
      const provider = id.slice(0, id.indexOf("/"));
      if (!(data.providers ?? {})[provider] && !providers[provider]) problems.push(`${name}: model ${id} has no provider entry for ${provider}`);
      models[id] = model;
      for (const problem of cliffProblems(model)) problems.push(`${name}: model ${id} ${problem}`);
    }
  }
  const sorted = (object) => Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)));
  return { catalog: { version: 1, providers: sorted(providers), models: sorted(models) }, problems };
}

function main() {
  const { values } = parseArgs({ options: { check: { type: "boolean", default: false }, keygen: { type: "string" } } });
  if (values.keygen) {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    if (existsSync(values.keygen)) throw new Error(`${values.keygen} exists; refusing to overwrite a key`);
    writeFileSync(values.keygen, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const keysDir = join(root, "catalog", "keys");
    mkdirSync(keysDir, { recursive: true });
    const publicPath = join(keysDir, `${new Date().toISOString().slice(0, 10)}.pub.pem`);
    writeFileSync(publicPath, publicKey.export({ type: "spki", format: "pem" }));
    console.log(`Private key: ${values.keygen} (keep it secret). Public key: ${publicPath} (commit it).`);
    return;
  }
  const files = readdirSync(modelsDir)
    .filter((name) => name.endsWith(".yaml"))
    .sort()
    .map((name) => ({ name, data: parseYaml(readFileSync(join(modelsDir, name), "utf8")) }));
  const { catalog, problems } = mergeCatalog(files);
  if (problems.length > 0) {
    console.error(`Catalog check failed:\n  ${problems.join("\n  ")}`);
    process.exitCode = 1;
    return;
  }
  const presetFiles = readdirSync(presetsDir)
    .filter((name) => name.endsWith(".yaml"))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(presetsDir, name), "utf8") }));
  const built = buildPresets(presetFiles, catalog);
  if (built.problems.length > 0) {
    console.error(`Preset check failed:\n  ${built.problems.join("\n  ")}`);
    process.exitCode = 1;
    return;
  }
  const count = Object.keys(catalog.models).length;
  if (values.check) {
    console.log(`Catalog check passed: ${files.length} files, ${count} models, ${built.presets.length} presets.`);
    return;
  }
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "presets.json"), `${JSON.stringify({ version: 1, presets: built.presets })}\n`);
  const bytes = Buffer.from(`${JSON.stringify({ ...catalog, generatedAt: new Date().toISOString() })}\n`);
  writeFileSync(join(outDir, "catalog.json"), bytes);
  const key = process.env.MERMAIDE_CATALOG_SIGNING_KEY;
  if (key) {
    const signature = sign(null, bytes, createPrivateKey(key)).toString("base64");
    writeFileSync(join(outDir, "catalog.json.sig"), `${signature}\n`);
  }
  console.log(`catalog/dist/catalog.json: ${count} models${key ? ", signed" : " (unsigned: MERMAIDE_CATALOG_SIGNING_KEY isn't set)"}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
