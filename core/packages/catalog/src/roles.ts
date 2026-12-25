import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isMap, isScalar, isSeq, parseDocument, type ParsedNode } from "yaml";
import { z } from "zod";
import { backupBeforeMigration, newerVersionMessage, versionStatus } from "../../../../schemas/versions.mjs";
import { CatalogLayer, ModelId } from "./schema.ts";
import { ensureWindowsPrivateDirectory, replaceWindowsPrivateFile, verifyExistingWindowsPrivateFile, writeWindowsPrivateFile } from "../../storage/src/windows-privacy.ts";

/** Mirrors schemas/v1/defs.schema.json `roleName`. */
export const RoleName = z.string().regex(/^[a-z][a-z0-9-]*$/, "a role name, for example backend");
/** `roles:` in models.yaml: each role's model chain, tried in order (R13.1). */
export const Roles = z.record(RoleName, z.array(ModelId).min(1).max(20));
export type Roles = z.infer<typeof Roles>;

export const DEFAULT_ROLE_GLOBS = {
  frontend: ["**/*.{tsx,jsx,css,scss,vue,svelte,astro,html}"],
  backend: ["**/*.{go,rs,py,java,kt,sql}", "**/server/**", "**/api/**"],
};
export const RoleGlobs = z.record(RoleName, z.array(z.string().min(1).max(1000)).min(1).max(200));
export const RoutingSettingsInput = z.object({
  auto: z.boolean().optional(),
  escalateAfterFailures: z.number().int().min(1).optional(),
  maxFilesBeforeEscalate: z.number().int().min(1).optional(),
  cacheAware: z.boolean().optional(),
  reviewSampleRate: z.number().min(0).max(1).optional(),
  minimumAgreementSamples: z.number().int().min(20).max(10000).optional(),
  minimumAgreement: z.number().min(0.85).max(1).optional(),
}).strict();
export const RoutingSettings = RoutingSettingsInput.transform((settings) => ({
  auto: settings.auto ?? false,
  escalateAfterFailures: settings.escalateAfterFailures ?? 2,
  maxFilesBeforeEscalate: settings.maxFilesBeforeEscalate ?? 5,
  cacheAware: settings.cacheAware ?? true,
  ...(settings.reviewSampleRate === undefined ? {} : { reviewSampleRate: settings.reviewSampleRate }),
  ...(settings.minimumAgreementSamples === undefined ? {} : { minimumAgreementSamples: settings.minimumAgreementSamples }),
  ...(settings.minimumAgreement === undefined ? {} : { minimumAgreement: settings.minimumAgreement }),
}));
const RoleSettingsInput = z.object({ roles: Roles.optional(), roleGlobs: RoleGlobs.optional(), routing: RoutingSettingsInput.optional() });
export const RoleSettings = RoleSettingsInput.transform((settings) => ({
  roles: settings.roles ?? {},
  roleGlobs: settings.roleGlobs ?? {},
  routing: RoutingSettings.parse(settings.routing ?? {}),
}));
export type RoleSettings = z.infer<typeof RoleSettings>;

/** Workspace values replace individual role/glob entries, not the entire user's map. */
export function mergeRoleSettings(user?: unknown, workspace?: unknown): RoleSettings {
  const lower = RoleSettingsInput.parse(user ?? {}), higher = RoleSettingsInput.parse(workspace ?? {});
  return RoleSettings.parse({
    roles: { ...lower.roles, ...higher.roles },
    roleGlobs: { ...DEFAULT_ROLE_GLOBS, ...lower.roleGlobs, ...higher.roleGlobs },
    routing: { ...lower.routing, ...higher.routing },
  });
}

/** One shipped role preset (catalog/presets/<id>.yaml, built into presets.json). */
export const Preset = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    label: z.string().min(1),
    summary: z.string(),
    roles: Roles,
  })
  .strict();
export type Preset = z.infer<typeof Preset>;

const PresetFile = z.object({ version: z.literal(1), presets: z.array(Preset) }).strict();

/** Read presets.json. A missing file means no presets; an invalid one throws with the reason. */
export function readPresets(path: string | undefined): Preset[] {
  if (!path || !existsSync(path)) return [];
  const parsed = PresetFile.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) throw new Error(`${path}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
  return parsed.data.presets;
}

/** The `roles` of a models.yaml layer, or an empty set when it has none or they're malformed. */
export function layerRoles(layer: CatalogLayer | undefined): Roles {
  const parsed = Roles.safeParse((layer as { roles?: unknown } | undefined)?.roles ?? {});
  return parsed.success ? parsed.data : {};
}

/**
 * Replace `roles:` in the user's models.yaml, keeping everything else in the file, comments
 * included. The file is written to a temporary name and renamed over the old one, so a crash
 * never leaves half a file, and it stays private to the user (0600).
 */
export function writeUserRoles(path: string, roles: Roles): void {
  if (process.platform === "win32") { ensureWindowsPrivateDirectory(dirname(path)); verifyExistingWindowsPrivateFile(path); }
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  const document = parseDocument(text === "" ? "version: 1\n" : text);
  if (document.errors.length > 0) throw new Error(`${path} isn't valid YAML, so it wasn't changed: ${document.errors[0]?.message ?? ""}`);
  // R52.1: a models.yaml from a newer Mermaide is read-only; a legacy one (no version) is backed up to `.bak-v0` before it's rewritten as version 1.
  const version = versionStatus("models", document.toJS() ?? {});
  if (version.status === "newer") throw new Error(`${path} ${newerVersionMessage("models", version.version)}`);
  if (version.status === "older" && text !== "") backupBeforeMigration(path, version.version, process.platform === "win32" ? { verify: verifyExistingWindowsPrivateFile, write: writeWindowsPrivateFile } : undefined);
  if (!document.has("version")) {
    if (isMap(document.contents)) {
      // Put it first; a comment above the first key is the file's header and stays above it.
      const pair = document.createPair<ParsedNode, ParsedNode>("version", 1);
      const first = document.contents.items[0];
      if (first && isScalar(first.key) && isScalar(pair.key) && first.key.commentBefore) {
        pair.key.commentBefore = first.key.commentBefore;
        first.key.commentBefore = null;
      }
      document.contents.items.unshift(pair);
    } else document.set("version", 1);
  }
  const node = document.createNode(roles);
  // Keep each chain on one line, the way the design writes them.
  if (isMap(node)) for (const pair of node.items) if (isSeq(pair.value)) pair.value.flow = true;
  document.set("roles", node);
  const next = document.toString();
  const check = CatalogLayer.safeParse(parseDocument(next).toJS());
  if (!check.success) throw new Error(`The new ${path} wouldn't be valid: ${check.error.issues[0]?.message ?? ""}`);
  if (process.platform === "win32") { replaceWindowsPrivateFile(path, next); return; }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, next, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}
