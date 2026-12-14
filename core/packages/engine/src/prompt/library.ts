// The prompt library (design: "Prompt library (R18)"). Modules live in the repo's `prompts/`
// folder as Markdown, each with a provenance header (R18.4) in an HTML comment:
//
//   <!--
//   module: workflows/spec-requirements
//   version: 1
//   agent: spec-requirements
//   source: …
//   license: Apache-2.0
//   -->
//
// A family variant (R18.2) is a full copy of a module for one model family, at
// `prompts/variants/<family>/<module>.md`, with `variant: <family>` in its header. The header is
// checked and stripped; the rest is the text.
//
// `prompts/manifest.yaml` (schemas/v1/prompt-manifest.schema.json) lists every module with its
// version, agent, variants, source, and license; the families, matched by model ID pattern,
// provider, SDK, or "runs locally", first match wins; and each agent's modules in order.
// `checkPromptLibrary` holds the manifest, the headers, and the files on disk to each other, and
// `PromptLibrary.load` refuses a library with problems, so the Core doesn't start with one.
//
// `core/build.mjs` copies `prompts/` next to the bundle, and `stageCore` ships it, so the bundled
// Core reads the same files.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { validateData } from "../../../../../schemas/validate.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
/** Where the library is: `prompts/` next to the bundled mermaide.mjs, else the repo's (this file is core/packages/engine/src/prompt). */
export const PROMPT_DIRS: readonly string[] = [path.join(here, "prompts"), path.resolve(here, "..", "..", "..", "..", "..", "prompts")];

export const MANIFEST_FILE = "manifest.yaml";
export const VARIANTS_DIR = "variants";
/** Licenses a module may carry (R18.4): ones that allow the text to be reused and changed. */
export const PROMPT_LICENSES: readonly string[] = ["Apache-2.0", "MIT"];
/** The `agent` of a module several agents share (`base/safety`). */
export const SHARED_MODULE = "*";

export interface PromptModule {
  readonly id: string;
  readonly version: string;
  readonly agent: string;
  readonly source: string;
  readonly license: string;
  /** The family this copy is for, or null for the base module. */
  readonly variant: string | null;
  readonly text: string;
}

export interface PromptFamily {
  readonly id: string;
  readonly models?: readonly string[];
  readonly providers?: readonly string[];
  readonly sdks?: readonly string[];
  readonly local?: boolean;
}

export interface ManifestModule {
  readonly id: string;
  readonly version: number;
  readonly agent: string;
  readonly source: string;
  readonly license: string;
  readonly variants?: readonly string[];
}

export interface PromptManifest {
  readonly version: 1;
  readonly families: readonly PromptFamily[];
  readonly modules: readonly ManifestModule[];
  readonly agents: Readonly<Record<string, readonly string[]>>;
  /** User-prompt templates (the editor's quick actions, R35): modules no system prompt is built from. */
  readonly templates?: readonly string[];
  /** Shared system defaults assembled after agent identity and before project context. */
  readonly rules?: readonly string[];
}
/** A user-prompt template, with `{{placeholders}}` the IDE fills in. */
export interface PromptTemplate {
  readonly id: string;
  readonly version: string;
  readonly text: string;
}

/** What the catalog says about a model, for picking its family. */
export interface ModelFacts {
  /** `provider/model`. */
  readonly id: string;
  /** The catalog provider's SDK (`anthropic`, `openai-compatible`, …). */
  readonly sdk?: string | undefined;
  /** Whether the model runs on this machine. */
  readonly local?: boolean | undefined;
}

/** An agent's system prompt from the library, for one family (or none). */
export interface AgentPrompt {
  readonly agent: string;
  readonly family: string | null;
  readonly text: string;
  /** Each module used, with the variant chosen (null: the base module). */
  readonly modules: readonly { readonly id: string; readonly variant: string | null; readonly version: string }[];
  /** The files the text came from, relative to the library folder. */
  readonly files: readonly string[];
}

const HEADER = /^<!--\n([\s\S]*?)\n-->\n/;
const REQUIRED = ["module", "version", "source", "license", "agent"] as const;
const MODULE_ID = /^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/;

/** Parse a module file: its header's fields and its text. Throws when the header is missing, incomplete, or names another module or variant. */
export function parsePromptModule(id: string, content: string, variant: string | null = null): PromptModule {
  const normalized = content.replace(/\r\n/g, "\n");
  const match = HEADER.exec(normalized);
  if (!match?.[1]) throw new Error(`Prompt module ${id} has no provenance header`);
  const fields = new Map(
    match[1].split("\n").flatMap((line) => {
      const at = line.indexOf(":");
      return at > 0 ? [[line.slice(0, at).trim(), line.slice(at + 1).trim()] as const] : [];
    }),
  );
  const named = fields.get("module");
  if (named && named !== id) throw new Error(`Prompt module ${id}'s header names ${named}`);
  for (const key of REQUIRED) if (!fields.get(key)) throw new Error(`Prompt module ${id}'s header has no ${key}`);
  const headerVariant = fields.get("variant") || null;
  if (headerVariant !== variant) throw new Error(variant ? `Prompt module ${id}'s ${variant} variant says variant: ${headerVariant ?? "(none)"}` : `Prompt module ${id} is a base module but its header says variant: ${headerVariant}`);
  const text = normalized.slice(match[0].length).trim();
  if (text === "") throw new Error(`Prompt module ${id} has no text`);
  return { id, version: fields.get("version") ?? "", agent: fields.get("agent") ?? "", source: fields.get("source") ?? "", license: fields.get("license") ?? "", variant, text };
}

const moduleFile = (id: string, variant: string | null): string => (variant ? path.posix.join(VARIANTS_DIR, variant, `${id}.md`) : `${id}.md`);

/** Read a base module (`workflows/project-setup`) from the first library folder that has it. */
export function loadPromptModule(id: string, dirs: readonly string[] = PROMPT_DIRS): PromptModule {
  if (!MODULE_ID.test(id)) throw new Error(`Not a prompt module id: ${id}`);
  for (const dir of dirs) {
    const file = path.join(dir, `${id}.md`);
    if (existsSync(file)) return parsePromptModule(id, readFileSync(file, "utf8"));
  }
  throw new Error(`Prompt module ${id} wasn't found in ${dirs.join(" or ")}`);
}

/** Every `.md` file under the library folder (forward-slash, relative), except READMEs. */
function markdownFiles(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(dir, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...markdownFiles(dir, relative));
    else if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "README.md") out.push(relative);
  }
  return out;
}

type ManifestRead = { readonly ok: true; readonly manifest: PromptManifest } | { readonly ok: false; readonly problems: readonly string[] };

/** Read and schema-check `manifest.yaml`. */
export function readPromptManifest(dir: string): ManifestRead {
  const file = path.join(dir, MANIFEST_FILE);
  if (!existsSync(file)) return { ok: false, problems: [`${MANIFEST_FILE}: not found in ${dir}`] };
  let data: unknown;
  try {
    data = parseYaml(readFileSync(file, "utf8"));
  } catch (error) {
    return { ok: false, problems: [`${MANIFEST_FILE}: ${error instanceof Error ? error.message : String(error)}`] };
  }
  const errors = validateData("prompt-manifest", data);
  if (errors.length > 0) return { ok: false, problems: errors.map((error) => `${MANIFEST_FILE}: ${error}`) };
  // Checked against schemas/v1/prompt-manifest.schema.json just above.
  return { ok: true, manifest: data as PromptManifest };
}

/**
 * Everything wrong with a library folder: the manifest against its schema, the manifest against
 * itself (families, agents, owners), and each file's header against its manifest entry, with no
 * file on disk left out of the manifest and no entry without its file. Empty when it's sound.
 */
export function checkPromptLibrary(dir: string): string[] {
  const read = readPromptManifest(dir);
  if (!read.ok) return [...read.problems];
  const { manifest } = read;
  const problems: string[] = [];
  const families = new Set<string>();
  for (const family of manifest.families) {
    if (families.has(family.id)) problems.push(`${MANIFEST_FILE}: family ${family.id} is listed twice`);
    families.add(family.id);
    if (!family.models?.length && !family.providers?.length && !family.sdks?.length && !family.local) problems.push(`${MANIFEST_FILE}: family ${family.id} matches no model`);
    for (const pattern of family.models ?? []) {
      try {
        new RegExp(pattern, "i");
      } catch {
        problems.push(`${MANIFEST_FILE}: family ${family.id}'s model pattern ${pattern} isn't a regular expression`);
      }
    }
  }
  const modules = new Map<string, ManifestModule>();
  for (const entry of manifest.modules) {
    if (modules.has(entry.id)) problems.push(`${MANIFEST_FILE}: module ${entry.id} is listed twice`);
    modules.set(entry.id, entry);
    for (const variant of entry.variants ?? []) if (!families.has(variant)) problems.push(`${MANIFEST_FILE}: module ${entry.id} has a variant for ${variant}, which isn't a family`);
  }
  const usedBy = new Map<string, string[]>();
  for (const [agent, list] of Object.entries(manifest.agents)) {
    if (new Set(list).size !== list.length) problems.push(`${MANIFEST_FILE}: agent ${agent} lists a module twice`);
    for (const id of list) {
      const entry = modules.get(id);
      if (!entry) problems.push(`${MANIFEST_FILE}: agent ${agent} uses ${id}, which isn't a module`);
      else if (entry.agent !== SHARED_MODULE && entry.agent !== agent) problems.push(`${MANIFEST_FILE}: agent ${agent} uses ${id}, which belongs to ${entry.agent}`);
      usedBy.set(id, [...(usedBy.get(id) ?? []), agent]);
    }
  }
  for (const id of manifest.rules ?? []) {
    const entry = modules.get(id);
    if (!entry) problems.push(`${MANIFEST_FILE}: shared rule ${id} isn't a module`);
    else if (entry.agent !== SHARED_MODULE) problems.push(`${MANIFEST_FILE}: shared rule ${id} must belong to ${SHARED_MODULE}`);
    if (usedBy.has(id)) problems.push(`${MANIFEST_FILE}: shared rule ${id} is also part of an agent prompt`);
    usedBy.set(id, ["shared rules"]);
  }
  for (const id of manifest.templates ?? []) {
    const entry = modules.get(id);
    if (!entry) problems.push(`${MANIFEST_FILE}: template ${id} isn't a module`);
    else if (entry.agent !== SHARED_MODULE) problems.push(`${MANIFEST_FILE}: template ${id} belongs to ${entry.agent}; a template belongs to ${SHARED_MODULE}`);
    else if (usedBy.has(id)) problems.push(`${MANIFEST_FILE}: template ${id} is also part of a system prompt (${(usedBy.get(id) ?? []).join(", ")})`);
  }
  const templates = new Set(manifest.templates ?? []);
  for (const entry of modules.values()) {
    if (!usedBy.has(entry.id) && !templates.has(entry.id)) problems.push(`${MANIFEST_FILE}: no agent or template uses module ${entry.id}`);
    if (entry.agent !== SHARED_MODULE && !manifest.agents[entry.agent]) problems.push(`${MANIFEST_FILE}: module ${entry.id} belongs to ${entry.agent}, which isn't an agent`);
  }
  // Files on disk against the manifest, both ways.
  const expected = new Map<string, { readonly entry: ManifestModule; readonly variant: string | null }>();
  for (const entry of modules.values()) {
    expected.set(moduleFile(entry.id, null), { entry, variant: null });
    for (const variant of entry.variants ?? []) expected.set(moduleFile(entry.id, variant), { entry, variant });
  }
  const present = new Set(markdownFiles(dir));
  for (const file of present) if (!expected.has(file)) problems.push(`${file}: not in ${MANIFEST_FILE}`);
  for (const [file, { entry, variant }] of expected) {
    if (!present.has(file)) {
      problems.push(`${file}: listed in ${MANIFEST_FILE} (${variant ? `${entry.id}'s ${variant} variant` : entry.id}) but missing`);
      continue;
    }
    let parsed: PromptModule;
    try {
      parsed = parsePromptModule(entry.id, readFileSync(path.join(dir, file), "utf8"), variant);
    } catch (error) {
      problems.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const compare: readonly [keyof PromptModule, string][] = [
      ["version", String(entry.version)],
      ["agent", entry.agent],
      ["source", entry.source],
      ["license", entry.license],
    ];
    for (const [key, want] of compare) if (parsed[key] !== want) problems.push(`${file}: header ${key} is ${String(parsed[key])}, ${MANIFEST_FILE} says ${want}`);
    if (!PROMPT_LICENSES.includes(parsed.license)) problems.push(`${file}: license ${parsed.license} isn't one of ${PROMPT_LICENSES.join(", ")}`);
  }
  return problems;
}

/** The loaded library: the manifest and every module and variant, checked. */
export class PromptLibrary {
  readonly dir: string;
  readonly manifest: PromptManifest;
  readonly #modules: ReadonlyMap<string, PromptModule>;
  readonly #families: readonly { readonly family: PromptFamily; readonly models: readonly RegExp[] }[];

  private constructor(dir: string, manifest: PromptManifest) {
    this.dir = dir;
    this.manifest = manifest;
    const modules = new Map<string, PromptModule>();
    for (const entry of manifest.modules) {
      for (const variant of [null, ...(entry.variants ?? [])]) {
        const file = moduleFile(entry.id, variant);
        modules.set(file, parsePromptModule(entry.id, readFileSync(path.join(dir, file), "utf8"), variant));
      }
    }
    this.#modules = modules;
    this.#families = manifest.families.map((family) => ({ family, models: (family.models ?? []).map((pattern) => new RegExp(pattern, "i")) }));
  }

  /** Load the first folder with a manifest. Throws with every problem when the library isn't sound. */
  static load(dirs: readonly string[] = PROMPT_DIRS): PromptLibrary {
    const dir = dirs.find((candidate) => existsSync(path.join(candidate, MANIFEST_FILE)) && statSync(candidate).isDirectory());
    if (!dir) throw new Error(`The prompt library (${MANIFEST_FILE}) wasn't found in ${dirs.join(" or ")}`);
    const problems = checkPromptLibrary(dir);
    if (problems.length > 0) throw new Error(`The prompt library in ${dir} has problems:\n- ${problems.join("\n- ")}`);
    const read = readPromptManifest(dir);
    if (!read.ok) throw new Error(read.problems.join("\n"));
    return new PromptLibrary(dir, read.manifest);
  }

  /** The family a model's variants come from (R18.2): the first family that matches, or undefined for the base modules. */
  family(model: ModelFacts): string | undefined {
    const slash = model.id.indexOf("/");
    const provider = slash > 0 ? model.id.slice(0, slash) : "";
    const name = slash > 0 ? model.id.slice(slash + 1) : model.id;
    for (const { family, models } of this.#families) {
      if (family.local && model.local) return family.id;
      if (family.providers?.includes(provider)) return family.id;
      if (model.sdk !== undefined && family.sdks?.includes(model.sdk)) return family.id;
      if (models.some((pattern) => pattern.test(name))) return family.id;
    }
    return undefined;
  }

  /** A module for a family: its variant when it has one, else the base module. */
  module(id: string, family?: string | null): PromptModule {
    const variant = family ? this.#modules.get(moduleFile(id, family)) : undefined;
    const module = variant ?? this.#modules.get(moduleFile(id, null));
    if (!module) throw new Error(`Prompt module ${id} isn't in the library`);
    return module;
  }

  /** Shared defaults do not use family variants or change an agent's tool authority. */
  rules(): string {
    return (this.manifest.rules ?? []).map(id => this.module(id).text).join("\n\n");
  }

  /** Whether the manifest builds a prompt for this agent. */
  has(agent: string): boolean {
    return Object.hasOwn(this.manifest.agents, agent);
  }

  /** An agent's system prompt: its modules in the manifest's order, each as the family's variant when there is one. */
  agent(agent: string, family?: string | null): AgentPrompt {
    const list = this.has(agent) ? this.manifest.agents[agent] : undefined;
    if (!list) throw new Error(`The prompt library has no agent ${agent}`);
    const modules = list.map((id) => this.module(id, family));
    return {
      agent,
      family: family ?? null,
      text: modules.map((module) => module.text).join("\n\n"),
      modules: modules.map((module) => ({ id: module.id, variant: module.variant, version: module.version })),
      files: modules.map((module) => moduleFile(module.id, module.variant)),
    };
  }
  /** The user-prompt templates (R35.2, R35.3), base modules only: the prompt goes to whichever model the session runs. */
  templates(): PromptTemplate[] {
    return (this.manifest.templates ?? []).map((id) => {
      const module = this.module(id);
      return { id: module.id, version: module.version, text: module.text };
    });
  }
}

let loaded: PromptLibrary | undefined;
/** The library next to the bundle or in the repo, loaded once. */
export function defaultPromptLibrary(): PromptLibrary {
  loaded ??= PromptLibrary.load();
  return loaded;
}
