import { createHash, randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { excludedOutput, type ToolOutput } from "@mermaide/engine";
import { applyCodexPatch, applyTextEdit, containsEditPlaceholder, parseCodexPatch } from "./edit-engine.ts";
import { looksBinary, type Workspace } from "./paths.ts";

export interface EditDiagnostic { readonly line: number; readonly character: number; readonly message: string; readonly code?: string | number; readonly syntax?: boolean }
export interface EditRepairInput { readonly sessionId: string; readonly path: string; readonly original: string; readonly oldText: string; readonly newText: string; readonly error: string }
export type EditRepairSuggestion = { readonly oldText: string; readonly newText: string } | { readonly noChangesRequired: true };
export interface EditWorkspaceOptions {
  readonly repair?: (input: EditRepairInput) => Promise<EditRepairSuggestion>;
  readonly workspace: Workspace;
  readonly readDenied?: (absolute: string) => boolean;
  readonly exclusion?: { excluded(absolute: string): { excluded: false } | { excluded: true; reason: string } };
  readonly maxRewriteTokens?: number;
  readonly diagnostics?: (absolute: string, text: string) => Promise<{ errors: readonly EditDiagnostic[]; available: boolean }>;
}
interface Snapshot { readonly text: string | null; readonly hash: string | null; readonly mode: number; readonly ino?: number; readonly dev?: number; readonly mtimeMs?: number; readonly ctimeMs?: number }
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const mutexes = new Map<string, Promise<void>>();
const MAX_EDIT_BYTES = 32 * 1024 * 1024;
const errorOutput = (output: string): ToolOutput => ({ output, isError: true });
function addedDiagnostics(before: readonly EditDiagnostic[], after: readonly EditDiagnostic[]): EditDiagnostic[] {
  const key = (error: EditDiagnostic) => JSON.stringify([error.code ?? "", error.message]);
  const counts = new Map<string, number>();
  for (const error of before) counts.set(key(error), (counts.get(key(error)) ?? 0) + 1);
  return after.filter((error) => { const count = counts.get(key(error)) ?? 0; if (count) { counts.set(key(error), count - 1); return false; } return true; });
}
export class EditWorkspace {
  readonly #options: EditWorkspaceOptions;
  readonly #reads = new Map<string, Map<string, string>>();
  constructor(options: EditWorkspaceOptions) {
    if (!Number.isFinite(options.maxRewriteTokens ?? 10_000) || (options.maxRewriteTokens ?? 10_000) < 1) throw new Error("maxRewriteTokens must be a positive finite number.");
    this.#options = options;
  }
  rememberRead(session: string, file: string, content: string): void {
    const absolute = this.#options.workspace.resolve(file);
    const records = this.#reads.get(session) ?? new Map<string, string>();
    records.set(absolute, hash(content)); this.#reads.set(session, records);
  }
  forgetSession(session: string): void { this.#reads.delete(session); }
  #admit(file: string): string {
    const { workspace, exclusion, readDenied } = this.#options; const absolute = workspace.resolve(file);
    if (!workspace.contains(absolute)) throw new Error("Refused: the path must be inside the workspace.");
    const excluded = exclusion?.excluded(absolute); if (excluded?.excluded) throw new Error(excludedOutput(excluded.reason));
    if (readDenied?.(absolute)) throw new Error("Refused: the current policy denies reading this file.");
    let current = workspace.root;
    const relative = path.relative(workspace.root, absolute);
    for (const part of relative.split(path.sep)) {
      current = path.join(current, part);
      try { const info = lstatSync(current); if (info.isSymbolicLink()) throw new Error("Refused: edit paths may not cross symlinks."); if (current !== absolute && !info.isDirectory()) throw new Error("Refused: an edit parent is not a directory."); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") break; throw error; }
    }
    return absolute;
  }
  #snapshot(absolute: string): Snapshot {
    this.#admit(absolute);
    let info; try { info = lstatSync(absolute); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { text: null, hash: null, mode: 0o644 }; throw error; }
    if (!info.isFile() || info.size > MAX_EDIT_BYTES) throw new Error("The edit target must be a regular text file no larger than 32 MiB.");
    const fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev || opened.size > MAX_EDIT_BYTES) throw new Error("The edit target changed while reading.");
      const storage = Buffer.alloc(opened.size + 1); let total = 0;
      while (total < storage.length) { const count = readSync(fd, storage, total, storage.length - total, total); if (!count) break; total += count; }
      const bytes = storage.subarray(0, total);
      const after = fstatSync(fd);
      if (bytes.length > MAX_EDIT_BYTES || opened.size !== after.size || opened.mtimeMs !== after.mtimeMs || opened.ctimeMs !== after.ctimeMs) throw new Error("The edit target changed while reading.");
      const text = bytes.toString("utf8");
      if (looksBinary(bytes) || !Buffer.from(text).equals(bytes)) throw new Error("Editing binary or non-UTF-8 files is unsupported.");
      return { text, hash: hash(text), mode: info.mode & 0o777, ino: info.ino, dev: info.dev, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
    } finally { closeSync(fd); }
  }
  #stale(absolute: string, current: Snapshot): Error {
    this.#admit(absolute);
    return new Error("Refused: the file changed since it was read or validated. Read it again before editing.\nCurrent content of " + this.#options.workspace.display(absolute) + ":\n" + (current.text ?? "(file does not exist)"));
  }
  #checkRead(session: string, absolute: string, current: Snapshot, expected?: string): void {
    const remembered = this.#reads.get(session)?.get(absolute);
    if (expected !== undefined && !/^[a-fA-F0-9]{64}$/.test(expected)) throw new Error("expected_hash must be the full SHA-256 hex digest of the file bytes.");
    if (expected !== undefined && expected.toLowerCase() !== current.hash || remembered !== undefined && remembered !== current.hash) throw this.#stale(absolute, current);
  }
  #unchanged(absolute: string, before: Snapshot): void {
    const current = this.#snapshot(absolute);
    if (current.hash !== before.hash || current.ino !== before.ino || current.dev !== before.dev || current.mtimeMs !== before.mtimeMs || current.ctimeMs !== before.ctimeMs) throw this.#stale(absolute, current);
  }
  async #locked(files: readonly string[], run: () => Promise<ToolOutput>): Promise<ToolOutput> {
    const releases: (() => void)[] = [];
    try {
      for (const file of [...new Set(files)].sort()) {
        const previous = mutexes.get(file) ?? Promise.resolve();
        let release!: () => void; const pending = new Promise<void>((resolve) => { release = resolve; });
        const current = previous.then(() => pending); mutexes.set(file, current);
        await previous; releases.push(() => { release(); if (mutexes.get(file) === current) mutexes.delete(file); });
      }
      return await run();
    } catch (error) { return errorOutput(error instanceof Error ? error.message : "The edit failed."); }
    finally { for (const release of releases.reverse()) release(); }
  }
  async #diagnostics(file: string, text: string): Promise<{ errors: readonly EditDiagnostic[]; available: boolean }> {
    this.#admit(file);
    if (!this.#options.diagnostics) return { errors: [], available: false };
    return await this.#options.diagnostics(file, text);
  }
  #replace(absolute: string, text: string, before: Snapshot, createdDirs?: Set<string>): void {
    this.#admit(absolute);
    const parent = path.dirname(absolute); let directory = this.#options.workspace.root;
    for (const part of path.relative(directory, parent).split(path.sep).filter(Boolean)) {
      directory = path.join(directory, part);
      try { mkdirSync(directory); createdDirs?.add(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      this.#admit(absolute);
    }
    // A sibling is committed by rename. No caller can observe a partially written file.
    const temporary = path.join(parent, ".mermaide-edit-" + randomUUID()); let fd: number | undefined;
    try {
      fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, before.mode);
      writeFileSync(fd, text, "utf8"); fsyncSync(fd); closeSync(fd); fd = undefined;
      this.#unchanged(absolute, before);
      if (realpathSync(parent) !== parent) throw new Error("Refused: the edit directory changed.");
      if (before.text === null) { linkSync(temporary, absolute); unlinkSync(temporary); } else renameSync(temporary, absolute);
    } finally { if (fd !== undefined) closeSync(fd); try { unlinkSync(temporary); } catch {} }
  }
  async #commit(session: string, snapshots: ReadonlyMap<string, Snapshot>, changes: ReadonlyMap<string, string | null>, detail = ""): Promise<ToolOutput> {
    const baseline = new Map<string, readonly EditDiagnostic[]>(); let available = true;
    // Finish every content/syntax check before any file mutation.
    for (const [file, text] of changes) {
      const before = snapshots.get(file)!;
      if (text !== null && Buffer.byteLength(text) > MAX_EDIT_BYTES) throw new Error("The edited file exceeds the 32 MiB edit limit.");
      const previous = await this.#diagnostics(file, before.text ?? ""); baseline.set(file, previous.errors);
      const staged = await this.#diagnostics(file, text ?? ""); available &&= previous.available && staged.available;
      const syntax = addedDiagnostics(previous.errors, staged.errors).filter((error) => error.syntax === true);
      if (!previous.errors.some((error) => error.syntax === true) && syntax.length) throw new Error("Refused: the edit introduces syntax errors:\n" + syntax.map((error) => this.#format(file, error)).join("\n"));
    }
    for (const [file, before] of snapshots) this.#unchanged(file, before);
    const committed: string[] = []; const createdDirs = new Set<string>();
    try {
      for (const [file, text] of changes) {
        this.#admit(file); this.#unchanged(file, snapshots.get(file)!);
        if (text === null) unlinkSync(file); else this.#replace(file, text, snapshots.get(file)!, createdDirs);
        committed.push(file);
        if (this.#snapshot(file).text !== text) throw new Error("The on-disk content did not match the edit after writing.");
      }
      const diagnostics: string[] = [];
      for (const [file, text] of changes) {
        const after = await this.#diagnostics(file, text ?? ""); available &&= after.available;
        diagnostics.push(...addedDiagnostics(baseline.get(file) ?? [], after.errors).map((error) => this.#format(file, error)));
      }
      for (const [file, text] of changes) if (this.#snapshot(file).text !== text) throw new Error("The file changed during post-write verification.");
      for (const [file, text] of changes) { if (text !== null) this.rememberRead(session, file, text); else this.#reads.get(session)?.delete(file); }
      const editedFiles = [...changes.keys()].map((file) => this.#options.workspace.display(file));
      return { output: "Applied edits to " + editedFiles.join(", ") + "." + (detail ? "\n" + detail : "") + (diagnostics.length ? "\nNew errors:\n" + diagnostics.join("\n") : "") + (!available ? "\nSyntax or language-server validation unavailable for one or more files; not verified." : ""), editedFiles };
    } catch (error) {
      const conflicts: string[] = [];
      for (const file of committed.reverse()) {
        try {
          const current = this.#snapshot(file), written = changes.get(file);
          if (current.text !== written) { conflicts.push(this.#options.workspace.display(file)); continue; }
          const before = snapshots.get(file)!;
          if (before.text === null) { if (current.text !== null) unlinkSync(file); }
          else this.#replace(file, before.text, { ...current, mode: before.mode });
          if (this.#snapshot(file).text !== before.text) conflicts.push(this.#options.workspace.display(file));
        } catch { conflicts.push(this.#options.workspace.display(file)); }
      }
      for (const directory of [...createdDirs].sort((a, b) => b.length - a.length)) { try { rmdirSync(directory); } catch (cleanup) { if (!["ENOENT", "ENOTEMPTY"].includes((cleanup as NodeJS.ErrnoException).code ?? "")) conflicts.push(this.#options.workspace.display(directory)); } }
      throw new Error((error instanceof Error ? error.message : "The write failed.") + (conflicts.length ? "\nRollback could not restore " + conflicts.join(", ") + "; external changes were preserved. Inspect these files." : "\nThe patch was rolled back."));
    }
  }
  #format(file: string, error: EditDiagnostic): string { return this.#options.workspace.display(file) + ":" + (error.line + 1) + ":" + (error.character + 1) + ": " + error.message; }
  async edit(session: string, input: { path: string; oldText: string; newText: string; replaceAll?: boolean; expected_hash?: string }): Promise<ToolOutput> {
    const absolute = this.#options.workspace.resolve(input.path);
    return this.#locked([absolute], async () => {
      const before = this.#snapshot(absolute); this.#checkRead(session, absolute, before, input.expected_hash);
      if (before.text === null) return errorOutput("No file at " + input.path + ".");
      const result = applyTextEdit({ original: before.text, oldText: input.oldText, newText: input.newText, ...(input.replaceAll !== undefined ? { replaceAll: input.replaceAll } : {}) });
      if (!result.ok) {
        let advisory = "";
        const missing = result.attempts.length === 7 && result.attempts.every((attempt) => attempt.candidates === 0);
        if (missing && this.#options.repair) {
          this.#admit(absolute);
          const suggestion = await this.#options.repair({ sessionId: session, path: this.#options.workspace.display(absolute), original: before.text, oldText: input.oldText, newText: input.newText, error: result.reason });
          this.#admit(absolute); this.#unchanged(absolute, before); this.#checkRead(session, absolute, before, input.expected_hash);
          if ("noChangesRequired" in suggestion) advisory = "\nThe advisory fixer reported noChangesRequired. The requested edit remains rejected.";
          else if (typeof suggestion.oldText === "string" && typeof suggestion.newText === "string" && suggestion.oldText.length + suggestion.newText.length <= 20_000) {
            const checked = applyTextEdit({ original: before.text, oldText: suggestion.oldText, newText: suggestion.newText });
            if (checked.ok) advisory = "\nSuggested next edit (advisory only; no files changed):\n" + JSON.stringify({ path: input.path, oldText: suggestion.oldText, newText: suggestion.newText, expected_hash: before.hash });
            else advisory = "\nThe advisory repair did not identify a unique safe edit.";
          } else advisory = "\nThe advisory repair exceeded the supported suggestion bounds.";
        } else if (missing) advisory = "\nNo advisory edit fixer is configured.";
        return errorOutput(result.reason + "\nNearest candidates:\n" + JSON.stringify(result.candidates) + advisory);
      }
      return this.#commit(session, new Map([[absolute, before]]), new Map([[absolute, result.text]]), "Matched with " + result.layer + ". Attempts: " + JSON.stringify(result.attempts));
    });
  }
  async write(session: string, input: { path: string; content: string; expected_hash?: string }): Promise<ToolOutput> {
    const absolute = this.#options.workspace.resolve(input.path);
    return this.#locked([absolute], async () => {
      const before = this.#snapshot(absolute); this.#checkRead(session, absolute, before, input.expected_hash);
      if (before.text !== null && Math.ceil(Buffer.byteLength(before.text) / 4) > (this.#options.maxRewriteTokens ?? 10_000)) return errorOutput("The existing file exceeds maxRewriteTokens; use edit or apply_patch.");
      if (containsEditPlaceholder(input.content) && !containsEditPlaceholder(before.text ?? "")) return errorOutput("The file contains a placeholder for omitted code; provide complete content.");
      return this.#commit(session, new Map([[absolute, before]]), new Map([[absolute, input.content]]));
    });
  }
  async patch(session: string, input: { patch: string; expected_hashes?: Readonly<Record<string, string>> }): Promise<ToolOutput> {
    let operations; try { operations = parseCodexPatch(input.patch); } catch (error) { return errorOutput(error instanceof Error ? error.message : "Invalid patch."); }
    const paths = [...new Set(operations.flatMap((operation) => [operation.path, ...(operation.kind === "update" && operation.moveTo ? [operation.moveTo] : [])]))];
    return this.#locked(paths.map((file) => this.#options.workspace.resolve(file)), async () => {
      const snapshots = new Map<string, Snapshot>(); const originals: Record<string, string> = Object.create(null);
      for (const file of paths) {
        const absolute = this.#options.workspace.resolve(file), before = this.#snapshot(absolute);
        this.#checkRead(session, absolute, before, input.expected_hashes?.[file]); snapshots.set(absolute, before);
        if (before.text !== null) originals[file] = before.text;
      }
      const result = applyCodexPatch({ files: originals, patch: input.patch });
      if (!result.ok) return errorOutput(result.reason + (result.candidates ? "\nNearest candidates:\n" + JSON.stringify(result.candidates) : ""));
      const changes = new Map(Object.entries(result.files).map(([file, content]) => [this.#options.workspace.resolve(file), content]));
      return this.#commit(session, snapshots, changes);
    });
  }
}
