// The file tools: read, write, ls, glob, and grep (design: `tools/`). Each declares what it reads
// or writes for the pipeline's exclusion and policy steps (R38, R10.1): a `read` of its path or
// folder, or a `write` of its file. Search results leave out files the policy wouldn't let the
// agent read (the `.env*` and key-file denies, R10.3), so grep can't read around a deny.
// Excluded files (`.mermaideignore` and connector files, R38.2) are refused by each tool too, on
// the path as resolved (the pipeline denies them first), left out of listings and search results
// without a trace of what they hold, and skipped by ripgrep through `--ignore-file`.
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { excludedOutput, type Tool, type ToolAction } from "@mermaide/engine";
import { z } from "zod";
import { clip, looksBinary, Workspace } from "./paths.ts";
import { runRipgrep } from "./ripgrep.ts";
import { EditWorkspace } from "./edit-workspace.ts";
import { parseCodexPatch } from "./edit-engine.ts";

export interface FileToolOptions {
  readonly workspace: Workspace;
  readonly edits?: EditWorkspace;
  /** Whether the permission policy denies reading a file (absolute path). Search results skip such files. */
  readonly readDenied?: (absolutePath: string) => boolean;
  /** The hard-deny exclusion (R38): `@mermaide/policy`'s Exclusion service. */
  readonly exclusion?: FileExclusion;
}

/** The part of `@mermaide/policy`'s Exclusion service the file tools use. */
export interface FileExclusion {
  excluded(absolutePath: string): { readonly excluded: false } | { readonly excluded: true; readonly reason: string };
  /** Excluded, or ignored by `.gitignore` (search scope only). */
  ignored(absolutePath: string): boolean;
  /** ripgrep `--ignore-file` arguments, for a search run from the workspace root. */
  ripgrepIgnoreFiles(): readonly string[];
}

/** The refusal for an excluded path, or undefined. It never says anything about the file but that it's excluded. */
function refusal(options: Pick<FileToolOptions, "exclusion">, absolute: string): { output: string; isError: true } | undefined {
  const verdict = options.exclusion?.excluded(absolute);
  return verdict?.excluded ? { output: excludedOutput(verdict.reason), isError: true } : undefined;
}

const PathArg = z.string().min(1).max(4096);
const problem = (tool: string, shape: string, error: z.ZodError) => ({ output: `The ${tool} tool needs ${shape}: ${error.issues.map((issue) => `${issue.path.join(".") || "args"} ${issue.message}`).join("; ")}`, isError: true });

/** Parse a tool's arguments; the action list is undefined when they don't parse (the call then fails on its own). */
const actionsFrom =
  <S extends z.ZodType>(schema: S, build: (args: z.output<S>) => ToolAction[]) =>
  (args: unknown): ToolAction[] | undefined => {
    const parsed = schema.safeParse(args ?? {});
    return parsed.success ? build(parsed.data) : undefined;
  };

// ── read ─────────────────────────────────────────────────────────────────────────

export const READ_DEFAULT_LINES = 2000;
const READ_MAX_LINE = 2000;
const READ_MAX_BYTES = 256 * 1024;
const ReadArgs = z.object({ path: PathArg, offset: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(10_000).optional() }).strict();

const defaultEdits = new WeakMap<Workspace, EditWorkspace>();
function editsFor(options: FileToolOptions): EditWorkspace {
  if (options.edits) return options.edits;
  let edits = defaultEdits.get(options.workspace);
  if (!edits) { edits = new EditWorkspace(options); defaultEdits.set(options.workspace, edits); }
  return edits;
}

export function readTool(options: FileToolOptions): Tool {
  const { workspace } = options;
  return {
    name: "read",
    description: `Read a text file. Lines come numbered; read a part of a long file with offset (the first line, from 1) and limit (default ${READ_DEFAULT_LINES} lines). The path is relative to the workspace root.`,
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "The file, relative to the workspace root." }, offset: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1 } },
      required: ["path"],
      additionalProperties: false,
    },
    effect: "read-only",
    timeoutMs: 10_000,
    permissions: actionsFrom(ReadArgs, (args) => [{ kind: "read", target: args.path, cwd: workspace.root }]),
    async run(args, context) {
      const parsed = ReadArgs.safeParse(args ?? {});
      if (!parsed.success) return problem("read", '{"path": "…"}', parsed.error);
      const absolute = workspace.resolve(parsed.data.path);
      const shown = workspace.display(absolute);
      const excluded = refusal(options, absolute);
      if (excluded) return excluded;
      if (options.readDenied?.(absolute)) return { output: "Refused: the current policy denies reading this file.", isError: true };
      const info = await stat(absolute).catch(() => undefined);
      if (!info) return { output: `No file at ${shown}.`, isError: true };
      if (info.isDirectory()) return { output: `${shown} is a folder; list it with the ls tool.`, isError: true };
      const data = await readFile(absolute);
      if (looksBinary(data)) return { output: `${shown} is a binary file (${data.length} bytes), so it isn't shown.`, isError: true };
      editsFor(options).rememberRead(context.sessionId, absolute, data.toString("utf8"));
      const lines = data.toString("utf8").split(/\r?\n/);
      if (lines.at(-1) === "") lines.pop();
      const first = (parsed.data.offset ?? 1) - 1;
      const limit = parsed.data.limit ?? READ_DEFAULT_LINES;
      const out: string[] = [];
      let bytes = 0;
      let index = first;
      for (; index < lines.length && index < first + limit; index += 1) {
        const line = `${String(index + 1).padStart(6)}\t${clip(lines[index] ?? "", READ_MAX_LINE)}`;
        bytes += line.length + 1;
        if (bytes > READ_MAX_BYTES) break;
        out.push(line);
      }
      if (lines.length === 0) out.push("(empty file)");
      else if (first >= lines.length) out.push(`(the file has ${lines.length} lines)`);
      else if (index < lines.length) out.push(`(${lines.length - index} more lines; continue with offset ${index + 1})`);
      return { output: out.join("\n"), ...(workspace.contains(absolute) ? { sourcePath: shown } : {}) };
    },
  };
}

// ── write ────────────────────────────────────────────────────────────────────────

const WriteArgs = z.object({ path: PathArg, content: z.string().max(4 * 1024 * 1024), expected_hash: z.string().regex(/^[a-fA-F0-9]{64}$/).optional() }).strict();

/** Write a workspace file, replacing its content. Nothing outside the workspace is written, through symlinks either. */
export function writeTool(options: FileToolOptions): Tool {
  const { workspace } = options;
  return {
    name: "write",
    description: "Write a file in the workspace, creating it (and its folders) or replacing its content. The path is relative to the workspace root.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "The file, relative to the workspace root." }, content: { type: "string", description: "The file's new content." } },
      required: ["path", "content"],
      additionalProperties: false,
    },
    // Writing the same content again leaves the same file: safe to re-run after a crash.
    effect: "idempotent",
    timeoutMs: 10_000,
    permissions: actionsFrom(WriteArgs, (args) => [...(options.edits ? [{ kind: "read" as const, target: args.path, cwd: workspace.root }] : []), { kind: "write", target: args.path, cwd: workspace.root }]),
    async run(args, context) {
      const parsed = WriteArgs.safeParse(args ?? {});
      if (!parsed.success) return problem("write", '{"path": "…", "content": "…"}', parsed.error);
      const target = await workspace.writable(parsed.data.path);
      if (target === null) return { output: "Refused: the path must be inside the workspace.", isError: true };
      const excluded = refusal(options, target);
      if (excluded) return excluded;
      const existing = await lstat(target).catch(() => undefined);
      if (existing?.isDirectory()) return { output: `${workspace.display(target)} is a folder.`, isError: true };
      const result = await editsFor(options).write(context.sessionId, { path: parsed.data.path, content: parsed.data.content, ...(parsed.data.expected_hash !== undefined ? { expected_hash: parsed.data.expected_hash } : {}) });
      if (options.edits || result.isError) return result;
      const rel = workspace.display(target);
      return { output: `${existing ? "Wrote" : "Created"} ${rel} (${Buffer.byteLength(parsed.data.content, "utf8")} bytes).`, editedFiles: [rel] };
    },
  };
}

const EditArgs = z.object({ path: PathArg, oldText: z.string().min(1), newText: z.string(), replaceAll: z.boolean().optional(), expected_hash: z.string().regex(/^[a-fA-F0-9]{64}$/).optional() }).strict();
const PatchArgs = z.object({ patch: z.string().min(1).max(32 * 1024 * 1024), expected_hashes: z.record(z.string(), z.string().regex(/^[a-fA-F0-9]{64}$/)).optional() }).strict();
export function editTool(options: FileToolOptions): Tool {
  return {
    name: "edit", description: "Replace a unique search block in a workspace file. Matching uses exact text, bounded whitespace and indentation normalization, then unique fuzzy matches at similarity 0.9. Read the file first; expected_hash may pin its SHA-256. Ambiguous matches change nothing.", effect: "idempotent", timeoutMs: 30_000,
    inputSchema: { type: "object", properties: { path: { type: "string" }, oldText: { type: "string" }, newText: { type: "string" }, replaceAll: { type: "boolean" }, expected_hash: { type: "string" } }, required: ["path", "oldText", "newText"], additionalProperties: false },
    permissions: actionsFrom(EditArgs, (args) => [{ kind: "read", target: args.path, cwd: options.workspace.root }, { kind: "write", target: args.path, cwd: options.workspace.root }]),
    async run(args, context) {
      const parsed = EditArgs.safeParse(args ?? {}); if (!parsed.success) return problem("edit", '{"path":"…","oldText":"…","newText":"…"}', parsed.error);
      return editsFor(options).edit(context.sessionId, { path: parsed.data.path, oldText: parsed.data.oldText, newText: parsed.data.newText, ...(parsed.data.replaceAll !== undefined ? { replaceAll: parsed.data.replaceAll } : {}), ...(parsed.data.expected_hash !== undefined ? { expected_hash: parsed.data.expected_hash } : {}) });
    },
  };
}
export function applyPatchTool(options: FileToolOptions): Tool {
  return {
    name: "apply_patch", description: "Apply a Codex *** Begin Patch block atomically. Supports Add File, Update File, Move to, Delete File, @@ contexts and End of File. Every hunk and file is validated before writes; failed writes roll back. expected_hashes maps workspace paths to their SHA-256.", effect: "idempotent", timeoutMs: 60_000,
    inputSchema: { type: "object", properties: { patch: { type: "string" }, expected_hashes: { type: "object", additionalProperties: { type: "string" } } }, required: ["patch"], additionalProperties: false },
    permissions(args) {
      const parsed = PatchArgs.safeParse(args ?? {}); if (!parsed.success) return undefined;
      try { const files = [...new Set(parseCodexPatch(parsed.data.patch).flatMap((operation) => [operation.path, ...(operation.kind === "update" && operation.moveTo ? [operation.moveTo] : [])]))]; return files.flatMap((target) => [{ kind: "read" as const, target, cwd: options.workspace.root }, { kind: "write" as const, target, cwd: options.workspace.root }]); } catch { return undefined; }
    },
    async run(args, context) {
      const parsed = PatchArgs.safeParse(args ?? {}); if (!parsed.success) return problem("apply_patch", '{"patch":"*** Begin Patch\\n…\\n*** End Patch"}', parsed.error);
      return editsFor(options).patch(context.sessionId, { patch: parsed.data.patch, ...(parsed.data.expected_hashes !== undefined ? { expected_hashes: parsed.data.expected_hashes } : {}) });
    },
  };
}

// ── ls ───────────────────────────────────────────────────────────────────────────

const LS_MAX = 1000;
const LsArgs = z.object({ path: PathArg.default(".") }).strict();

export function lsTool(options: FileToolOptions): Tool {
  const { workspace } = options;
  return {
    name: "ls",
    description: "List a folder's entries (folders end with /). The path is relative to the workspace root; the default is the root.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "The folder (default: the workspace root)." } }, additionalProperties: false },
    effect: "read-only",
    timeoutMs: 10_000,
    permissions: actionsFrom(LsArgs, (args) => [{ kind: "read", target: args.path, cwd: workspace.root }]),
    async run(args) {
      const parsed = LsArgs.safeParse(args ?? {});
      if (!parsed.success) return problem("ls", '{"path": "…"}', parsed.error);
      const absolute = workspace.resolve(parsed.data.path);
      const shown = workspace.display(absolute);
      const excluded = refusal(options, absolute);
      if (excluded) return excluded;
      const entries = await readdir(absolute, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => error);
      if (entries instanceof Error) return { output: entries.code === "ENOTDIR" ? `${shown} is a file; read it with the read tool.` : `No folder at ${shown}.`, isError: true };
      const visible = entries.filter((entry) => entry.name !== ".git" && !options.exclusion?.excluded(path.join(absolute, entry.name)).excluded);
      const hidden = entries.length - visible.length - (entries.some((entry) => entry.name === ".git") ? 1 : 0);
      const names = visible
        .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.isSymbolicLink() ? `${entry.name}@` : entry.name))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const note = hidden > 0 ? [`(${hidden} excluded ${hidden === 1 ? "entry" : "entries"} not shown)`] : [];
      if (names.length === 0) return { output: [`${shown} is empty.`, ...note].join("\n") };
      const listed = names.slice(0, LS_MAX);
      return { output: [`${shown}/`, ...listed.map((name) => `  ${name}`), ...(names.length > LS_MAX ? [`(${names.length - LS_MAX} more entries)`] : []), ...note].join("\n") };
    },
  };
}

// ── glob and grep (ripgrep) ──────────────────────────────────────────────────────

/**
 * Arguments every ripgrep search starts with: hidden files included, `.git` left out, and, for a
 * search run from the workspace root, the exclusion rules (R38; their patterns are relative to
 * the root). Results are filtered through the Exclusion service either way.
 */
function searchArgs(options: FileToolOptions, fromRoot: boolean): string[] {
  // .gitignore counts without a git repository too, as it does for checkpoints.
  const ignoreFiles = fromRoot ? (options.exclusion?.ripgrepIgnoreFiles() ?? []) : [];
  return ["--hidden", "--glob", "!.git", "--no-config", "--no-require-git", ...ignoreFiles.flatMap((file) => ["--ignore-file", file])];
}

const GLOB_MAX = 1000;
const GlobArgs = z.object({ pattern: z.string().min(1).max(1000), path: PathArg.default(".") }).strict();

export function globTool(options: FileToolOptions): Tool {
  const { workspace } = options;
  return {
    name: "glob",
    description: 'Find files by name with a glob pattern ("**/*.ts", "src/**/test_*.py"). Honors .gitignore; excluded files never appear. Paths come back relative to the workspace root.',
    inputSchema: {
      type: "object",
      properties: { pattern: { type: "string", description: "The glob, matched against paths under the folder." }, path: { type: "string", description: "The folder to search (default: the workspace root)." } },
      required: ["pattern"],
      additionalProperties: false,
    },
    effect: "read-only",
    timeoutMs: 30_000,
    permissions: actionsFrom(GlobArgs, (args) => [{ kind: "read", target: args.path, cwd: workspace.root }]),
    async run(args, context) {
      const parsed = GlobArgs.safeParse(args ?? {});
      if (!parsed.success) return problem("glob", '{"pattern": "…"}', parsed.error);
      const folder = workspace.resolve(parsed.data.path);
      const excluded = refusal(options, folder);
      if (excluded) return excluded;
      // The glob is matched relative to the folder, so ripgrep runs there. A glob that matches
      // a path overrides ripgrep's ignore rules (`**/*` reaches into ignored folders), so the
      // results are filtered again: nothing excluded, and nothing `.gitignore` leaves out.
      const result = await runRipgrep({ args: ["--files", ...searchArgs(options, folder === workspace.root), "--glob", parsed.data.pattern, "--", "."], cwd: folder, signal: context.signal, maxBytes: 1024 * 1024 });
      if (result.code === 2 && result.stdout === "") return { output: `glob failed: ${clip(result.stderr.trim(), 2000)}`, isError: true };
      const files = result.stdout
        .split("\n")
        .filter(Boolean)
        .map((file) => path.resolve(folder, file))
        .filter((file) => options.exclusion?.ignored(file) !== true)
        .map((file) => workspace.display(file))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (files.length === 0) return { output: `No files match ${parsed.data.pattern}.` };
      return { output: [...files.slice(0, GLOB_MAX), ...(files.length > GLOB_MAX || result.truncated ? [`(more files match; narrow the pattern)`] : [])].join("\n") };
    },
  };
}

const GREP_MAX_MATCHES = 200;
const GrepArgs = z
  .object({
    pattern: z.string().min(1).max(2000),
    path: PathArg.default("."),
    include: z.string().min(1).max(1000).optional(),
    ignoreCase: z.boolean().default(false),
    literal: z.boolean().default(false),
  })
  .strict();

const RgMatch = z.object({
  type: z.literal("match"),
  data: z.object({ path: z.object({ text: z.string() }), line_number: z.number().int(), lines: z.object({ text: z.string() }).partial() }),
});

export function grepTool(options: FileToolOptions): Tool {
  const { workspace } = options;
  return {
    name: "grep",
    description: "Search file contents with a regular expression (ripgrep syntax), or a fixed string with literal. Honors .gitignore; excluded files are never searched. Narrow it with path and include (a glob such as \"*.ts\"). Results are file:line: text.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "The regular expression (or the text, with literal)." },
        path: { type: "string", description: "The folder or file to search (default: the workspace root)." },
        include: { type: "string", description: 'Only files matching this glob, such as "*.ts".' },
        ignoreCase: { type: "boolean" },
        literal: { type: "boolean", description: "Match the pattern as plain text." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    effect: "read-only",
    timeoutMs: 30_000,
    permissions: actionsFrom(GrepArgs, (args) => [{ kind: "read", target: args.path, cwd: workspace.root }]),
    async run(args, context) {
      const parsed = GrepArgs.safeParse(args ?? {});
      if (!parsed.success) return problem("grep", '{"pattern": "…"}', parsed.error);
      const { pattern, include, ignoreCase, literal } = parsed.data;
      const target = workspace.resolve(parsed.data.path);
      const excluded = refusal(options, target);
      if (excluded) return excluded;
      // From the root with a relative path, so the exclusion rules (relative to the root) apply.
      const inside = workspace.contains(target, { allowRoot: true });
      const searched = inside ? (workspace.relative(target) ?? "").split("/").join(path.sep) || "." : target;
      const recheckIgnored = include !== undefined && inside && options.exclusion?.ignored(target) !== true;
      const flags = ["--json", "--max-columns", "500", "--max-columns-preview", ...(ignoreCase ? ["--ignore-case"] : []), ...(literal ? ["--fixed-strings"] : []), ...(include ? ["--glob", include] : [])];
      const result = await runRipgrep({ args: [...flags, ...searchArgs(options, inside), "-e", pattern, "--", searched], cwd: workspace.root, signal: context.signal });
      if (result.code === 2 && result.stdout === "") return { output: `grep failed: ${clip(result.stderr.trim(), 2000)}`, isError: true };
      const byFile = new Map<string, string[]>();
      let count = 0;
      let skipped = 0;
      for (const line of result.stdout.split("\n")) {
        if (!line.startsWith('{"type":"match"')) continue;
        let json: unknown;
        try {
          json = JSON.parse(line);
        } catch {
          continue;
        }
        const match = RgMatch.safeParse(json);
        if (!match.success) continue;
        const absolute = path.resolve(workspace.root, match.data.data.path.text);
        // An excluded file leaves no trace: not even a count of its matches. An `include` glob
        // overrides ripgrep's ignore rules, so then `.gitignore` is applied here too (unless the
        // search named an ignored path itself).
        if (options.exclusion?.excluded(absolute).excluded) continue;
        if (recheckIgnored && options.exclusion?.ignored(absolute)) continue;
        // A file the policy denies reading (a `.env`, a key) stays out of the results.
        if (options.readDenied?.(absolute)) {
          skipped += 1;
          continue;
        }
        if (count >= GREP_MAX_MATCHES) {
          count += 1;
          continue;
        }
        count += 1;
        const file = workspace.display(absolute);
        const lines = byFile.get(file) ?? [];
        lines.push(`${match.data.data.line_number}: ${clip((match.data.data.lines.text ?? "").replace(/\r?\n$/, ""), 500)}`);
        byFile.set(file, lines);
      }
      if (count === 0) return { output: skipped > 0 ? `No matches in files the agent may read (${skipped} matches in files the policy denies were left out).` : `No matches for ${pattern}.` };
      const out = [...byFile].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).flatMap(([file, lines]) => [file, ...lines.map((entry) => `  ${entry}`)]);
      if (count > GREP_MAX_MATCHES || result.truncated) out.push(`(showing ${GREP_MAX_MATCHES} matches of ${result.truncated ? "more than " : ""}${count}; narrow the search)`);
      if (skipped > 0) out.push(`(${skipped} matches in files the policy denies were left out)`);
      return { output: out.join("\n") };
    },
  };
}
