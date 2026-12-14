#!/usr/bin/env node
// Builds the publishable schema bundle: build/output/schemas/v1/*.schema.json
// plus index.json (name, id, title, and SHA-256 of each file). A future workflow publishes this
// folder to Mermaide's schema URL once that domain exists (Requirement 43.4).

import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { schemaValidator } from "../schemas/validate.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "schemas", "v1");
const out = join(root, "build", "output", "schemas", "v1");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const entries = [];
for (const file of readdirSync(source).filter((f) => f.endsWith(".schema.json")).sort()) {
  const name = file.replace(".schema.json", "");
  const text = readFileSync(join(source, file), "utf8");
  const schema = JSON.parse(text);
  if (name !== "defs") schemaValidator(/** @type {any} */ (name));
  copyFileSync(join(source, file), join(out, file));
  entries.push({ name, id: schema.$id, title: schema.title, file, sha256: createHash("sha256").update(text).digest("hex") });
}
writeFileSync(join(out, "index.json"), `${JSON.stringify({ version: 1, schemas: entries }, null, 2)}\n`);
console.log(`Built ${entries.length} schemas into build/output/schemas/v1/.`);
