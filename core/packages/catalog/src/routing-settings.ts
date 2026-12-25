import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseDocument } from "yaml";
import { backupBeforeMigration, newerVersionMessage, versionStatus } from "../../../../schemas/versions.mjs";
import { RoutingSettings, RoutingSettingsInput } from "./roles.ts";
import { CatalogLayer } from "./schema.ts";
import { ensureWindowsPrivateDirectory, verifyExistingWindowsPrivateFile, writeWindowsPrivateFile } from "../../storage/src/windows-privacy.ts";

export function normalizedRoutingSettings(value: unknown) {
  const settings = RoutingSettings.parse(value);
  return { ...settings, reviewSampleRate: settings.reviewSampleRate ?? 0.1, minimumAgreementSamples: settings.minimumAgreementSamples ?? 20, minimumAgreement: settings.minimumAgreement ?? 0.85 };
}
function source(path: string) {
  if (process.platform === "win32") verifyExistingWindowsPrivateFile(path);
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  const document = parseDocument(text || "version: 1\n");
  if (document.errors.length) throw new Error("models.yaml is invalid and was not changed.");
  const revision = text ? createHash("sha256").update(text).digest("hex") : null;
  return { text, document, revision };
}
export function routingConfiguration(path: string, workspace: unknown) {
  const current = source(path), value = current.document.toJS() as { routing?: unknown } | null;
  const userFields = versionStatus("models", value ?? {}).status === "newer" ? {} : RoutingSettingsInput.parse(value?.routing ?? {});
  const workspaceFields = RoutingSettingsInput.parse(typeof workspace === "object" && workspace !== null && "routing" in workspace ? workspace.routing ?? {} : {});
  const user = normalizedRoutingSettings(userFields), effective = normalizedRoutingSettings({ ...userFields, ...workspaceFields });
  return { revision: current.revision, user, effective, sources: Object.fromEntries(Object.keys(effective).map(key => [key, Object.hasOwn(workspaceFields, key) ? "workspace" as const : "user" as const])) };
}

/** Caller serializes cooperating writers; compare the inspected revision again before atomic replacement. */
export function writeUserRouting(path: string, input: unknown, revision: string | null): void {
  if (process.platform === "win32") ensureWindowsPrivateDirectory(dirname(path));
  const settings = RoutingSettingsInput.parse(input), current = source(path);
  if (current.revision !== revision) throw new Error("Routing settings changed; reload before saving.");
  const version = versionStatus("models", current.document.toJS() ?? {});
  if (version.status === "newer") throw new Error(newerVersionMessage("models", version.version));
  if (version.status === "older" && current.text) backupBeforeMigration(path, version.version, process.platform === "win32" ? { verify: verifyExistingWindowsPrivateFile, write: writeWindowsPrivateFile } : undefined);
  if (!current.document.has("version")) current.document.set("version", 1);
  current.document.set("routing", current.document.createNode(settings));
  const next = current.document.toString(); CatalogLayer.parse(parseDocument(next).toJS());
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    if (process.platform === "win32") writeWindowsPrivateFile(temporary, next);
    else { writeFileSync(temporary, next, { mode: 0o600, flag: "wx" }); chmodSync(temporary, 0o600); }
    if (source(path).revision !== revision) throw new Error("Routing settings changed before saving.");
    renameSync(temporary, path);
    if (process.platform === "win32") verifyExistingWindowsPrivateFile(path);
  } finally { rmSync(temporary, { force: true }); }
}
