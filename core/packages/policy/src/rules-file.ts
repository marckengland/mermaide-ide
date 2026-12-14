// "Always allow" (R10.2): add rules to a permissions.yaml, workspace or user. The file keeps
// its comments and layout; the new rules go at the end, so they win (last match wins). A file
// that doesn't parse or validate is left alone, and a rule that's already there isn't added again.
// A file from a newer Mermaide is read-only and never written (R52.1); an older one is migrated
// first by `prepare` (the config compiler's `prepareConfigWrite`, which keeps a backup).
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Document, isSeq, parseDocument } from "yaml";
import { newerVersionMessage, versionStatus } from "../../../../schemas/versions.mjs";
import { PermissionsFile, type PermissionKind } from "./schema.ts";

export interface NewRule {
  readonly kind: PermissionKind;
  readonly pattern: string;
  readonly decision: "allow";
}

export type WriteResult = { readonly ok: true; readonly added: number } | { readonly ok: false; readonly message: string };

/** Readies a config file for a write: migrates an older one (with its backup), refuses a newer one. */
export type PrepareWrite = (input: { readonly file: string; readonly schema: "permissions" }) => { readonly ok: true } | { readonly ok: false; readonly message: string };

/** Read and validate a permissions.yaml. A missing file is an empty one. */
export function readPermissionsFile(file: string): { ok: true; config: unknown; exists: boolean } | { ok: false; message: string } {
  if (!existsSync(file)) return { ok: true, config: { version: 1 }, exists: false };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return { ok: false, message: `${file} can't be read: ${error instanceof Error ? error.message : String(error)}` };
  }
  const doc = parseDocument(text);
  if (doc.errors.length > 0) return { ok: false, message: `${file} isn't valid YAML: ${doc.errors[0]?.message ?? "parse error"}` };
  return { ok: true, config: doc.toJS() ?? { version: 1 }, exists: true };
}

/** Append rules to `file`, creating it (and its folder) when needed. */
export function appendRules(file: string, rules: readonly NewRule[], options: { readonly prepare?: PrepareWrite } = {}): WriteResult {
  let doc: Document;
  if (existsSync(file)) {
    const prepared = options.prepare?.({ file, schema: "permissions" });
    if (prepared && !prepared.ok) return { ok: false, message: `No rule was added: ${prepared.message}` };
    const text = readFileSync(file, "utf8");
    const parsed = parseDocument(text);
    if (parsed.errors.length > 0) return { ok: false, message: `${file} isn't valid YAML, so no rule was added. Fix it first: ${parsed.errors[0]?.message ?? "parse error"}` };
    const version = versionStatus("permissions", parsed.toJS() ?? {});
    if (version.status === "newer") return { ok: false, message: `No rule was added: ${file} ${newerVersionMessage("permissions", version.version)}` };
    if (version.status === "older") return { ok: false, message: `${file} has no version (it's in an older format), so no rule was added. Add "version: 1" at the top, or let Mermaide migrate it by reloading the config.` };
    const valid = PermissionsFile.safeParse(parsed.toJS() ?? {});
    if (!valid.success) return { ok: false, message: `${file} doesn't match the permissions schema, so no rule was added. Fix it first: ${valid.error.issues[0]?.message ?? "invalid"}` };
    doc = parsed;
  } else {
    doc = new Document({ version: 1 });
  }
  const existing = PermissionsFile.parse(doc.toJS() ?? { version: 1 }).rules ?? [];
  const fresh = rules.filter((rule, index) => rules.findIndex((other) => other.kind === rule.kind && other.pattern === rule.pattern) === index && !existing.some((other) => other.kind === rule.kind && other.pattern === rule.pattern && other.decision === rule.decision));
  if (fresh.length === 0) return { ok: true, added: 0 };
  if (!isSeq(doc.get("rules"))) doc.set("rules", doc.createNode([]));
  for (const rule of fresh) {
    const node = doc.createNode({ kind: rule.kind, pattern: rule.pattern, decision: rule.decision });
    node.flow = true;
    doc.addIn(["rules"], node);
  }
  const check = PermissionsFile.safeParse(doc.toJS());
  if (!check.success) return { ok: false, message: `The new rule doesn't validate: ${check.error.issues[0]?.message ?? "invalid"}` };
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, String(doc));
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    return { ok: false, message: `${file} can't be written: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { ok: true, added: fresh.length };
}
