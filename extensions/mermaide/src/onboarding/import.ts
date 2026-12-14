import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseConnectorJson } from "../../../../core/packages/config/src/connector-json.ts";
import type { EditorInstall } from "./paths.ts";

const LIMIT = 1024 * 1024;
const preference = new Map<string, "string" | "number" | "boolean">([
  ["editor.fontFamily", "string"], ["editor.fontSize", "number"], ["editor.fontWeight", "string"], ["editor.lineHeight", "number"], ["editor.letterSpacing", "number"], ["editor.tabSize", "number"], ["editor.insertSpaces", "boolean"], ["editor.detectIndentation", "boolean"], ["editor.wordWrap", "string"], ["editor.lineNumbers", "string"], ["editor.renderWhitespace", "string"], ["editor.cursorStyle", "string"], ["editor.minimap.enabled", "boolean"], ["editor.bracketPairColorization.enabled", "boolean"], ["workbench.colorTheme", "string"], ["workbench.iconTheme", "string"], ["workbench.preferredDarkColorTheme", "string"], ["workbench.preferredLightColorTheme", "string"], ["window.zoomLevel", "number"], ["files.autoSave", "string"], ["files.trimTrailingWhitespace", "boolean"], ["files.insertFinalNewline", "boolean"],
]);
const safeCommand = /^(?:-?(?:cursor(?:Up|Down|Left|Right|Home|End|Top|Bottom|PageUp|PageDown)(?:Select)?|editor\.action\.(?:commentLine|blockComment|selectAll|formatDocument|copyLinesDownAction|copyLinesUpAction|moveLinesUpAction|moveLinesDownAction)|workbench\.action\.(?:files\.(?:save|saveAll|openFile)|quickOpen|showCommands|closeActiveEditor|nextEditor|previousEditor)))$/;
const extensionId = /^[a-z0-9][a-z0-9-]*[.][a-z0-9][a-z0-9-]*$/i;
export interface ImportedKeybinding { readonly key: string; readonly command: string; readonly when?: string }
interface Snapshot { readonly path: string; readonly hash: string | null }
interface Target extends Snapshot { readonly content: string }
export interface EditorImport {
  readonly source: EditorInstall;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly keybindings: readonly ImportedKeybinding[];
  readonly extensions: readonly string[];
  readonly skipped: readonly string[];
  readonly snapshots: readonly Snapshot[];
  readonly targets: readonly Target[];
}
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function digest(text: string): string { return createHash("sha256").update(text).digest("hex"); }
async function read(path: string): Promise<string | null> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > LIMIT) throw new Error("Import requires a regular file smaller than 1 MiB.");
    return await readFile(path, "utf8");
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
function object(text: string | null): Record<string, unknown> { const data = parseConnectorJson(text ?? "{}"); if (!record(data)) throw new Error("Settings must contain a JSON object."); return data; }
function array(text: string | null): unknown[] { const data = parseConnectorJson(text ?? "[]"); if (!Array.isArray(data)) throw new Error("Keybindings or extension lists must contain a JSON array."); return data; }
function append(text: string | null, entries: readonly unknown[], kind: "object" | "array"): string {
  const current = text ?? (kind === "object" ? "{}" : "[]");
  if (entries.length === 0) return current;
  const end = current.lastIndexOf(kind === "object" ? "}" : "]");
  const added = entries.map((entry) => kind === "object" ? entry as string : JSON.stringify(entry)).join(",\n  ");
  for (const comma of ["", ","]) {
    const next = `${current.slice(0, end)}${comma}\n  ${added}\n${current.slice(end)}`;
    try { parseConnectorJson(next); return next; } catch { /* Try the separator needed by this JSONC document. */ }
  }
  throw new Error("The current profile could not be merged.");
}
export async function detectEditors(candidates: readonly EditorInstall[]): Promise<EditorInstall[]> {
  const found: EditorInstall[] = [];
  for (const candidate of candidates) {
    if (await read(join(candidate.user, "settings.json")) !== null || await read(join(candidate.user, "keybindings.json")) !== null || await read(join(candidate.extensions, "extensions.json")) !== null) found.push(candidate);
  }
  return found;
}
export async function prepareEditorImport(source: EditorInstall, target: string): Promise<EditorImport> {
  const paths = [join(source.user, "settings.json"), join(source.user, "keybindings.json"), join(source.extensions, "extensions.json"), join(target, "settings.json"), join(target, "keybindings.json")];
  const texts = await Promise.all(paths.map(read));
  const settings: Record<string, unknown> = Object.create(null); const skipped: string[] = [];
  const existing = object(texts[3]!);
  for (const [key, value] of Object.entries(object(texts[0]!))) {
    const expected = preference.get(key);
    if (!expected || typeof value !== expected || typeof value === "string" && (value.length > 256 || /[\r\n\0]|(?:sk-|ghp_|github_pat_|Bearer\s)/i.test(value)) || typeof value === "number" && !Number.isFinite(value)) { skipped.push(key); continue; }
    if (Object.hasOwn(existing, key)) { skipped.push(key); continue; }
    settings[key] = value;
  }
  const currentKeys = array(texts[4]!);
  const keybindings: ImportedKeybinding[] = [];
  for (const entry of array(texts[1]!)) {
    if (!record(entry) || typeof entry.key !== "string" || entry.key.length > 120 || typeof entry.command !== "string" || !safeCommand.test(entry.command) || Object.hasOwn(entry, "args") || entry.when !== undefined && (typeof entry.when !== "string" || entry.when.length > 500)) { skipped.push("keybinding"); continue; }
    if ([...currentKeys, ...keybindings].some((key) => record(key) && key.key === entry.key && key.when === entry.when)) { skipped.push("keybinding"); continue; }
    keybindings.push({ key: entry.key, command: entry.command, ...(typeof entry.when === "string" ? { when: entry.when } : {}) });
  }
  const extensions: string[] = [];
  for (const entry of array(texts[2]!)) {
    const id = record(entry) && record(entry.identifier) ? entry.identifier.id : undefined;
    if (typeof id === "string" && extensionId.test(id) && !extensions.includes(id.toLowerCase())) extensions.push(id.toLowerCase());
    else skipped.push("extension entry");
  }
  const snapshots = paths.map((path, index) => ({ path, hash: texts[index] === null ? null : digest(texts[index]!) }));
  return {
    source, settings, keybindings, extensions, skipped, snapshots,
    targets: [
      { ...snapshots[3]!, content: append(texts[3]!, Object.entries(settings).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`), "object") },
      { ...snapshots[4]!, content: append(texts[4]!, keybindings, "array") },
    ],
  };
}
/** Recheck the reviewed inputs before staged per-file renames; restore earlier writes on failure. */
export async function applyEditorImport(preview: EditorImport): Promise<void> {
  const before = new Map<string, string | null>();
  for (const snapshot of preview.snapshots) {
    const text = await read(snapshot.path);
    if ((text === null ? null : digest(text)) !== snapshot.hash) throw new Error("The import source or target changed. Preview the import again.");
    before.set(snapshot.path, text);
  }
  const staged: { path: string; temp: string }[] = []; const written: string[] = [];
  try {
    for (const target of preview.targets) {
      if (before.get(target.path) === target.content) continue;
      await mkdir(dirname(target.path), { recursive: true });
      const temp = `${target.path}.${randomUUID()}.import`;
      await writeFile(temp, target.content, { encoding: "utf8", mode: 0o600, flag: "wx" }); staged.push({ path: target.path, temp });
    }
    for (const snapshot of preview.snapshots) {
      const current = await read(snapshot.path);
      if ((current === null ? null : digest(current)) !== snapshot.hash) throw new Error("The import source or target changed. Preview the import again.");
    }
    for (const entry of staged) { await rename(entry.temp, entry.path); written.push(entry.path); }
  } catch (error) {
    for (const path of written.reverse()) {
      const content = before.get(path);
      if (content === null) await rm(path, { force: true });
      else if (content !== undefined) await writeFile(path, content, { encoding: "utf8", mode: 0o600 });
    }
    throw error;
  } finally { await Promise.all(staged.map(({ temp }) => rm(temp, { force: true }))); }
}
