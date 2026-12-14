import { randomUUID } from "node:crypto";
// `#` references in the chat (R2.6, design: "References"). #File and #Folder read through the
// workspace APIs (an unsaved editor buffer wins over the file on disk), #Problems comes from
// languages.getDiagnostics, #Terminal from the active terminal's recent output (recorded through
// the shell integration API), #Git Diff from the git extension, and #Spec from the Core. Each
// resolves to a content part with its source, cut to what one reference may hold. #File and
// #Folder go through the Core's exclusion check (R38): an excluded file or folder is never
// attached, and #Folder leaves out excluded and .gitignore'd entries.
import { MAX_REFERENCE_CHARS, MAX_REFERENCE_TOTAL_CHARS, SpecContent, SpecList, type ChatReferenceChip, type ReferenceKind, type ReferencePart, type ReferenceRange } from "@mermaide/protocol";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";
import { fileChip, sliceLines } from "../editor/requests.ts";
import { checkExclusion, ExclusionCheckError, listFolder } from "./exclusion.ts";
import type { CoreCall } from "./store.ts";

const MAX_FOLDER_ENTRIES = 500;
const MAX_FOLDER_DEPTH = 4;
const MAX_PROBLEMS = 500;
const runGit = promisify(execFile);
/** Recent output kept per terminal. */
const TERMINAL_KEEP_CHARS = 64 * 1024;
const SKIPPED_FOLDERS = new Set([".git", "node_modules", ".hg", ".svn", "dist", "out", ".next", "target"]);

/** Cut text to `max` characters, saying so. */
function cap(text: string, max = MAX_REFERENCE_CHARS): { text: string; truncated: boolean } {
  return text.length <= max ? { text, truncated: false } : { text: text.slice(0, max), truncated: true };
}

/** Terminal escape sequences (colors, cursor moves, OSC titles), which mean nothing to a model. */
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
export const stripAnsi = (text: string): string => text.replace(ANSI, "").replace(/\r(?!\n)/g, "");

/**
 * Records each terminal's recent commands and output through shell integration, so #Terminal
 * can include them. Terminals without shell integration record nothing.
 */
export class TerminalOutput implements vscode.Disposable {
  readonly #buffers = new Map<vscode.Terminal, string>();
  readonly #disposables: vscode.Disposable[] = [];

  constructor() {
    this.#disposables.push(
      vscode.window.onDidStartTerminalShellExecution((event) => void this.#record(event.terminal, event.execution)),
      vscode.window.onDidCloseTerminal((terminal) => this.#buffers.delete(terminal)),
    );
  }

  async #record(terminal: vscode.Terminal, execution: vscode.TerminalShellExecution): Promise<void> {
    this.#append(terminal, `$ ${execution.commandLine.value}\n`);
    for await (const chunk of execution.read()) this.#append(terminal, stripAnsi(chunk));
  }

  #append(terminal: vscode.Terminal, text: string): void {
    const next = (this.#buffers.get(terminal) ?? "") + text;
    this.#buffers.set(terminal, next.length > TERMINAL_KEEP_CHARS ? next.slice(next.length - TERMINAL_KEEP_CHARS) : next);
  }

  recent(terminal: vscode.Terminal): string | undefined {
    return this.#buffers.get(terminal);
  }

  dispose(): void {
    for (const disposable of this.#disposables) disposable.dispose();
    this.#buffers.clear();
  }
}

/** The part of the git extension's API (`vscode.git`, version 1) that #Git Diff uses, checked at runtime. */
interface GitRepository {
  readonly rootUri: vscode.Uri;
  diff(cached?: boolean): Promise<string>;
}
async function gitRepositories(): Promise<{ repository: GitRepository; gitPath: string }[]> {
  const extension = vscode.extensions.getExtension("vscode.git");
  if (!extension) return [];
  const exported: unknown = extension.isActive ? extension.exports : await extension.activate();
  if (typeof exported !== "object" || exported === null || !("getAPI" in exported) || typeof exported.getAPI !== "function") return [];
  const api: unknown = exported.getAPI(1);
  if (typeof api !== "object" || api === null || !("repositories" in api) || !Array.isArray(api.repositories)) return [];
  const git = "git" in api && typeof api.git === "object" && api.git !== null ? api.git : undefined;
  const gitPath = git && "path" in git && typeof git.path === "string" && git.path.length > 0 ? git.path : "git";
  return api.repositories
    .filter((repository: unknown): repository is GitRepository => typeof repository === "object" && repository !== null && "diff" in repository && typeof repository.diff === "function" && "rootUri" in repository)
    .map((repository) => ({ repository, gitPath }));
}

/** A workspace-relative path for display and for the model; absolute outside the workspace. */
const relative = (uri: vscode.Uri): string => vscode.workspace.asRelativePath(uri, (vscode.workspace.workspaceFolders?.length ?? 0) > 1);

/** The file a chip's source names: relative to a workspace folder, or absolute. */
async function locate(source: string): Promise<vscode.Uri | undefined> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const candidates: vscode.Uri[] = [];
  if (/^([A-Za-z]:[\\/]|\/)/.test(source)) candidates.push(vscode.Uri.file(source));
  for (const folder of folders) {
    candidates.push(vscode.Uri.joinPath(folder.uri, source));
    // Multi-root paths start with the folder's name.
    if (source.startsWith(`${folder.name}/`)) candidates.push(vscode.Uri.joinPath(folder.uri, source.slice(folder.name.length + 1)));
  }
  for (const candidate of candidates) {
    try {
      await vscode.workspace.fs.stat(candidate);
      return candidate;
    } catch {
      // Try the next place it could be.
    }
  }
  return undefined;
}

/** Refuse an excluded file or folder (R38.2). The check fails closed: without an answer from the Core, nothing is attached. */
async function refuseExcluded(call: CoreCall, uri: vscode.Uri, source: string): Promise<void> {
  let excluded: string | null;
  try {
    const [status] = await checkExclusion(call, [uri.fsPath]);
    excluded = status?.excluded ?? null;
  } catch (error) {
    const reason = error instanceof ExclusionCheckError ? error.message : String(error);
    throw new Error(vscode.l10n.t("Couldn't check whether {0} is excluded, so it isn't attached: {1}", source, reason));
  }
  if (excluded !== null) throw new Error(vscode.l10n.t("{0} can't be attached: it's {1}.", source, excluded));
}

/** A file, or some of its lines (a range reference from the editor, R35.1). */
async function fileText(call: CoreCall, source: string, range: ReferenceRange | undefined): Promise<{ text: string; truncated: boolean }> {
  const uri = await locate(source);
  if (!uri) throw new Error(vscode.l10n.t("{0} doesn't exist any more.", source));
  await refuseExcluded(call, uri, source);
  const lines = (text: string) => cap(range ? sliceLines(text, range) : text);
  const open = vscode.workspace.textDocuments.find((document) => document.uri.toString() === uri.toString());
  if (open) return lines(open.getText());
  const bytes = await vscode.workspace.fs.readFile(uri);
  if (bytes.subarray(0, 8192).includes(0)) return { text: vscode.l10n.t("(A binary file of {0} bytes; its content isn't included.)", bytes.length), truncated: false };
  return lines(new TextDecoder("utf-8", { fatal: false }).decode(bytes));
}

async function folderText(call: CoreCall, source: string): Promise<{ text: string; truncated: boolean }> {
  const root = await locate(source);
  if (!root) throw new Error(vscode.l10n.t("{0} doesn't exist any more.", source));
  await refuseExcluded(call, root, source);
  let listing: Awaited<ReturnType<typeof listFolder>>;
  try {
    listing = await listFolder({
      call,
      root: root.fsPath,
      heading: `${source}/`,
      readDirectory: async (folder) => (await vscode.workspace.fs.readDirectory(vscode.Uri.file(folder))).map(([name, type]) => ({ name, directory: (type & vscode.FileType.Directory) !== 0 })),
      join: (parent, name) => vscode.Uri.joinPath(vscode.Uri.file(parent), name).fsPath,
      maxEntries: MAX_FOLDER_ENTRIES,
      maxDepth: MAX_FOLDER_DEPTH,
      skipped: SKIPPED_FOLDERS,
    });
  } catch (error) {
    if (!(error instanceof ExclusionCheckError)) throw error;
    throw new Error(vscode.l10n.t("Couldn't check which files in {0} are excluded, so it isn't attached: {1}", source, error.message));
  }
  const lines = listing.left > 0 ? [...listing.lines, vscode.l10n.t("({0} entries ignored by .gitignore or excluded aren't listed.)", listing.left)] : listing.lines;
  const capped = cap(lines.join("\n"));
  return { text: capped.text, truncated: listing.truncated || capped.truncated };
}

const SEVERITY: Record<vscode.DiagnosticSeverity, string> = {
  [vscode.DiagnosticSeverity.Error]: "error",
  [vscode.DiagnosticSeverity.Warning]: "warning",
  [vscode.DiagnosticSeverity.Information]: "info",
  [vscode.DiagnosticSeverity.Hint]: "hint",
};

async function problemsText(call: CoreCall): Promise<{ text: string; truncated: boolean; paths: string[] }> {
  const uris = vscode.languages.getDiagnostics().map(([uri]) => uri);
  const statuses = await checkExclusion(call, uris.map((uri) => uri.fsPath));
  const allowed = uris.filter((uri, index) => uri.scheme === "file" && statuses[index]?.excluded === null);
  const rows = allowed
    .flatMap((uri) => vscode.languages.getDiagnostics(uri).map((diagnostic) => ({ uri, diagnostic })))
    .sort((a, b) => a.diagnostic.severity - b.diagnostic.severity || relative(a.uri).localeCompare(relative(b.uri)) || a.diagnostic.range.start.line - b.diagnostic.range.start.line);
  const paths = allowed.map((uri) => uri.fsPath);
  if (rows.length === 0) return { text: vscode.l10n.t("No problems in the workspace."), truncated: false, paths };
  const lines = rows.slice(0, MAX_PROBLEMS).map(({ uri, diagnostic }) => {
    const code = typeof diagnostic.code === "object" ? diagnostic.code.value : diagnostic.code;
    const where = `${relative(uri)}:${diagnostic.range.start.line + 1}:${diagnostic.range.start.character + 1}`;
    return `${where} ${SEVERITY[diagnostic.severity]}: ${diagnostic.message.replace(/\s*\n\s*/g, " ")}${diagnostic.source ? ` [${diagnostic.source}${code === undefined ? "" : ` ${code}`}]` : ""}`;
  });
  const capped = cap(lines.join("\n"));
  return { text: capped.text, truncated: capped.truncated || rows.length > MAX_PROBLEMS, paths };
}

async function gitDiffText(call: CoreCall): Promise<{ text: string; truncated: boolean; paths: string[] }> {
  const repositories = await gitRepositories();
  if (repositories.length === 0) return { text: vscode.l10n.t("No Git repository is open, or the Git extension is off."), truncated: false, paths: [] };
  const parts: string[] = [];
  const paths = new Set<string>();
  for (const { repository, gitPath } of repositories) {
    const name = relative(repository.rootUri) || ".";
    for (const staged of [true, false]) {
      // Discover names without reading patches. Disabling renames exposes both endpoints,
      // so an excluded old path cannot leak through an allowed rename destination.
      const args = ["-C", repository.rootUri.fsPath, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--submodule=short", ...(staged ? ["--cached"] : [])];
      const options = { env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" }, maxBuffer: 8 * 1024 * 1024, timeout: 30_000, windowsHide: true };
      const listed = await runGit(gitPath, [...args, "--name-only", "-z", "--"], options);
      const candidates = listed.stdout.split("\0").filter(Boolean);
      const statuses = await checkExclusion(call, candidates.map((path) => join(repository.rootUri.fsPath, path)));
      const allowed = candidates.filter((_path, index) => statuses[index]?.excluded === null);
      if (allowed.length === 0) continue;
      const diff = await runGit(gitPath, [...args, "--", ...allowed], options);
      for (const path of allowed) paths.add(join(repository.rootUri.fsPath, path));
      if (diff.stdout.trim()) parts.push(`# ${name}: ${staged ? "staged" : "not staged"}\n${diff.stdout}`);
    }
  }
  return { ...(parts.length > 0 ? cap(parts.join("\n")) : { text: vscode.l10n.t("No uncommitted changes."), truncated: false }), paths: [...paths] };
}

function terminalText(terminals: TerminalOutput, name: string): { text: string; truncated: boolean } {
  // The terminal that was active when the reference was added, if it's still open.
  const terminal = vscode.window.terminals.find((candidate) => candidate.name === name) ?? vscode.window.activeTerminal;
  if (!terminal) return { text: vscode.l10n.t("No terminal is open."), truncated: false };
  const recent = terminals.recent(terminal);
  if (!recent) return { text: vscode.l10n.t("No output recorded from the terminal “{0}” yet. Output is recorded for commands run with shell integration on.", terminal.name), truncated: false };
  return cap(recent);
}

/** Resolve `#Spec`: its documents from the Core, each under its own heading. */
async function specText(call: CoreCall, source: string): Promise<{ text: string; truncated: boolean }> {
  const slash = source.lastIndexOf("/");
  const root = source.slice(0, slash);
  const id = source.slice(slash + 1);
  const result = await call("getSpec", { params: { id }, query: root ? { root } : {} });
  if (!result.ok) throw new Error(result.error.message);
  const spec = SpecContent.parse(result.value);
  return { text: spec.files.map((file) => `## ${file.name}\n\n${file.text}`).join("\n\n"), truncated: spec.truncated };
}

const chipKey = (chip: Pick<ChatReferenceChip, "kind" | "source" | "range">): string => `${chip.kind}\u0000${chip.source}${chip.range ? `\u0000${chip.range.startLine}-${chip.range.endLine}` : ""}`;

export class ReferenceResolver {
  readonly #call: CoreCall;
  readonly #terminals: TerminalOutput;
  /**
   * The chips this window's pickers handed out. Webview content is untrusted, so only these
   * are read: a webview can't name a path of its own (say `~/.ssh/id_ed25519`) and have the
   * host send the file to a model.
   */
  readonly #issued = new Set<string>();

  constructor(options: { readonly call: CoreCall; readonly terminals: TerminalOutput }) {
    this.#call = options.call;
    this.#terminals = options.terminals;
  }

  /**
   * Read every chip into a reference part, in order, within the message's total budget. A
   * reference that can't be read fails the send, so nothing is silently left out.
   */
  readonly #extensions = new Map<string, () => Promise<{text:string;paths:string[];truncated:boolean}>>();
  extensionChip(id:string,resolve:()=>Promise<{label:string;text:string;paths:readonly string[]}>,signal:AbortSignal):ChatReferenceChip {
    if(this.#extensions.size>=200)throw Error("Extension reference limit reached. Dispose old providers before adding more.");
    const chip:ChatReferenceChip={kind:"problems",label:`#${id}`,source:`extension:${id}:${randomUUID()}`};
    this.#issued.add(chipKey(chip));
    this.#extensions.set(chipKey(chip),async()=>{
      if(signal.aborted)throw Error("Reference provider disposed.");
      const reference=await resolve();
      if(signal.aborted)throw Error("Reference provider disposed.");
      if(!Array.isArray(reference.paths)||reference.paths.length>10000||typeof reference.text!=="string")throw Error("Invalid extension reference.");
      for(const source of reference.paths)await refuseExcluded(this.#call,vscode.Uri.file(join(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "",source)),source);
      return {text:reference.text,paths:[...reference.paths],truncated:false};
    });
    signal.addEventListener("abort",()=>{this.#extensions.delete(chipKey(chip));this.#issued.delete(chipKey(chip));},{once:true});
    return chip;
  }
  async resolve(chips: readonly ChatReferenceChip[]): Promise<ReferencePart[]> {
    const parts: ReferencePart[] = [];
    let budget = MAX_REFERENCE_TOTAL_CHARS;
    for (const chip of chips) {
      if (!this.#issued.has(chipKey(chip))) throw new Error(vscode.l10n.t("{0} wasn't added with the reference picker. Add it again with #.", chip.label));
      const content = this.#extensions.has(chipKey(chip)) ? await this.#extensions.get(chipKey(chip))!() : await this.#content(chip);
      const fitted = cap(content.text, Math.min(MAX_REFERENCE_CHARS, budget));
      budget -= fitted.text.length;
      // A range's lines go with its source, so the model knows where the code sits in the file.
      const source = chip.range ? `${chip.source}:${chip.range.startLine}-${chip.range.endLine}` : chip.source;
      parts.push({ type: "reference", kind: chip.kind, label: chip.label, source: source.slice(0, 2000), text: fitted.text, ...(content.paths === undefined ? {} : { paths: content.paths }), ...(content.truncated || fitted.truncated ? { truncated: true } : {}) });
    }
    return parts;
  }

  /** Let the user pick what a reference points at; the chip is remembered as one this host issued. */
  async pick(kind: ReferenceKind): Promise<ChatReferenceChip | null> {
    const chip = await this.#pick(kind);
    if (chip) this.#issued.add(chipKey(chip));
    return chip;
  }

  /**
   * A `#File` chip for code in the editor (R35): the file, or `range` of it. Refused like the
   * picker's when the file is excluded (R38), and remembered as one this host issued.
   */
  async editorChip(uri: vscode.Uri, range?: ReferenceRange): Promise<ChatReferenceChip> {
    if (uri.scheme !== "file") throw new Error(vscode.l10n.t("Only files saved on disk can be sent to the chat. Save this one first."));
    const source = relative(uri);
    await refuseExcluded(this.#call, uri, source);
    const chip = fileChip(source, range);
    this.#issued.add(chipKey(chip));
    return chip;
  }

  async #content(chip: ChatReferenceChip): Promise<{ text: string; truncated: boolean; paths?: string[] }> {
    switch (chip.kind) {
      case "file":
        return fileText(this.#call, chip.source, chip.range);
      case "folder":
        return folderText(this.#call, chip.source);
      case "problems":
        return problemsText(this.#call);
      case "terminal":
        return terminalText(this.#terminals, chip.source);
      case "git-diff":
        return gitDiffText(this.#call);
      case "spec":
        return specText(this.#call, chip.source);
      default: {
        const _exhaustive: never = chip.kind;
        return _exhaustive;
      }
    }
  }

  /** Kinds with nothing to pick return their chip at once. */
  async #pick(kind: ReferenceKind): Promise<ChatReferenceChip | null> {
    switch (kind) {
      case "file":
      case "folder": {
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: kind === "file",
          canSelectFolders: kind === "folder",
          canSelectMany: false,
          ...(vscode.workspace.workspaceFolders?.[0] ? { defaultUri: vscode.workspace.workspaceFolders[0].uri } : {}),
          openLabel: kind === "file" ? vscode.l10n.t("Reference File") : vscode.l10n.t("Reference Folder"),
        });
        const uri = picked?.[0];
        if (!uri) return null;
        const source = relative(uri);
        // Say so at once rather than when the message is sent.
        try {
          await refuseExcluded(this.#call, uri, source);
        } catch (error) {
          void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
          return null;
        }
        return { kind, label: kind === "file" ? `#File ${source}` : `#Folder ${source}`, source };
      }
      case "problems":
        return { kind, label: "#Problems", source: "workspace" };
      case "terminal": {
        const name = vscode.window.activeTerminal?.name ?? "terminal";
        return { kind, label: `#Terminal ${name}`, source: name };
      }
      case "git-diff":
        return { kind, label: "#Git Diff", source: "working tree" };
      case "spec": {
        const listed = await this.#call("listSpecs", {});
        const specs = listed.ok ? SpecList.safeParse(listed.value) : undefined;
        if (!specs?.success) {
          void vscode.window.showErrorMessage(vscode.l10n.t("Couldn't list the specs: {0}", listed.ok ? vscode.l10n.t("unexpected response") : listed.error.message));
          return null;
        }
        if (specs.data.specs.length === 0) {
          void vscode.window.showInformationMessage(vscode.l10n.t("This workspace has no specs in .mermaide/specs or .kiro/specs."));
          return null;
        }
        const choice = await vscode.window.showQuickPick(
          specs.data.specs.map((spec) => ({ label: spec.id, description: spec.root, detail: spec.files.join(", "), spec })),
          { placeHolder: vscode.l10n.t("Pick a spec to reference") },
        );
        if (!choice) return null;
        return { kind, label: `#Spec ${choice.spec.id}`, source: `${choice.spec.root}/${choice.spec.id}` };
      }
      default: {
        const _exhaustive: never = kind;
        return _exhaustive;
      }
    }
  }
}
