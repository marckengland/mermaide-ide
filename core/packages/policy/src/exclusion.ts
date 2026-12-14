// File exclusion (R38; design: "File exclusion"). One matcher over three kinds of files, all in
// gitignore syntax:
//
// - `.mermaideignore` in any workspace folder, and `~/.mermaide/.mermaideignore` (its patterns
//   apply from the workspace root, like git's global excludes);
// - other tools' exclusion files, read through their connectors (`.cursorignore`, `.aiexclude`,
//   `.geminiignore`; @mermaide/config's `CONNECTOR_EXCLUSION_FILES`);
// - `.gitignore` (and `.git/info/exclude`), which only scope search, globbing, indexing, and
//   `#Folder` expansion: an ignored file can still be read when it's named.
//
// The first two are a hard deny: an excluded file is never read or written by an agent tool,
// attached, inlined, or reachable from a sandboxed process. Each file name is its own family,
// matched as git matches `.gitignore`: a deeper folder's file beats a shallower one, a later line
// beats an earlier one, `!` re-includes, and nothing inside an excluded folder can be re-included.
// Families don't override each other: a path is excluded when any family excludes it, so a
// `.mermaideignore` negation can't re-include what `.cursorignore` excludes.
// SPDX-License-Identifier: Apache-2.0
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, writeFileSync, type Dirent } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { canonicalPath, FOLD_CASE, lexicalRelative, pathBelow } from "./paths.ts";

export const MERMAIDE_IGNORE = ".mermaideignore";

// ── gitignore syntax ─────────────────────────────────────────────────────────────
//
// A port of git's own matcher (wildmatch.c's `dowild`, and dir.c's `parse_path_pattern`,
// `match_basename`, `match_pathname`, and `add_patterns_from_buffer`, as of git 2.55), so a
// pattern means here what it means to git, quirks included:
//
// - `**` crosses folders only between the start or a `/` and the end or a `/` (`\/` too), and
//   `**/` also matches no folder, repeats included (`**/**/src` matches `src`); any other run of
//   stars is a plain `*` (`a**b`, `x/a**`).
// - Classes take ranges, `\` escapes, and `[:alpha:]`-style classes, never match `/`, and a
//   reversed range (`[z-a]`) matches only its first character. An unclosed `[` or an unknown
//   `[:name:]` makes the whole pattern match nothing, as does a trailing `\`.
// - Matching is on UTF-8 bytes (`?` is one byte, so it doesn't match `é`), and case folding is
//   ASCII only. With it on, git folds the text and the pattern's plain characters but not a
//   class's single characters or an escaped one: `[A]` and `\A` then match neither `A` nor `a`.
// - Exactly one trailing `/` is taken off (so `a//` matches nothing), a UTF-8 BOM at the start
//   of the file is skipped, and a NUL ends its line.

export interface IgnoreRule {
  /** `!pattern`: re-includes what an earlier rule excluded. */
  readonly negated: boolean;
  /** `pattern/`: matches folders only. */
  readonly dirOnly: boolean;
  /** Has a `/` before its end: matched from the file's folder, not at any depth. */
  readonly anchored: boolean;
  /** The pattern as written, without `!`, a leading `/`, or the trailing `/`. */
  readonly pattern: string;
  /** `pattern` as UTF-8 bytes, what's matched. */
  readonly glob: Uint8Array;
  /** How many leading bytes of `glob` have no `*`, `?`, `[`, or `\` (git's `nowildcardlen`). */
  readonly literalPrefix: number;
  /** Folds ASCII case, as git does with `core.ignorecase`. */
  readonly foldCase: boolean;
  /** 1-based line in its file. */
  readonly line: number;
}

// wildmatch's results.
const WM_MATCH = 0;
const WM_NOMATCH = 1;
const WM_ABORT_ALL = -1;
const WM_ABORT_TO_STARSTAR = -2;

const NUL = 0x00;
const SLASH = 0x2f;
const STAR = 0x2a;
const QUESTION = 0x3f;
const OPEN = 0x5b;
const CLOSE = 0x5d;
const BACKSLASH = 0x5c;
const BANG = 0x21;
const CARET = 0x5e;
const DASH = 0x2d;
const COLON = 0x3a;

// git's locale-independent ASCII ctype (ctype.c, sane-ctype.h); nothing at 128 and up.
const isUpper = (c: number): boolean => c >= 0x41 && c <= 0x5a;
const isLower = (c: number): boolean => c >= 0x61 && c <= 0x7a;
const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
const isAlpha = (c: number): boolean => isUpper(c) || isLower(c);
const isPrint = (c: number): boolean => c >= 0x20 && c <= 0x7e;
const isSpace = (c: number): boolean => c === 0x09 || c === 0x0a || c === 0x0d || c === 0x20;
const toLower = (c: number): number => (isUpper(c) ? c + 0x20 : c);
const toUpper = (c: number): number => (isLower(c) ? c - 0x20 : c);
const isGlobSpecial = (c: number): boolean => c === STAR || c === QUESTION || c === OPEN || c === BACKSLASH;

/** `[:name:]` classes; `fold` is wildmatch's WM_CASEFOLD (the text byte is already folded). */
const POSIX_CLASSES: ReadonlyMap<string, (c: number, fold: boolean) => boolean> = new Map(
  Object.entries({
    alnum: (c: number) => isAlpha(c) || isDigit(c),
    alpha: isAlpha,
    blank: (c: number) => c === 0x20 || c === 0x09,
    cntrl: (c: number) => c < 0x20 || c === 0x7f,
    digit: isDigit,
    graph: (c: number) => isPrint(c) && !isSpace(c),
    lower: isLower,
    print: isPrint,
    punct: (c: number) => isPrint(c) && !isSpace(c) && !isAlpha(c) && !isDigit(c),
    space: isSpace,
    upper: (c: number, fold: boolean) => isUpper(c) || (fold && isLower(c)),
    xdigit: (c: number) => isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66),
  }),
);

/** A byte, or NUL past the end (the C strings git matches end in one). */
const at = (bytes: Uint8Array, index: number): number => bytes[index] ?? NUL;

interface WildFlags {
  /** WM_PATHNAME: `*`, `?`, and classes don't match `/`, and `**` is special. */
  readonly pathname: boolean;
  /** WM_CASEFOLD. */
  readonly fold: boolean;
}

/** wildmatch.c's `dowild`: the pattern from byte `p` against the text from byte `t`. */
function dowild(pattern: Uint8Array, p: number, text: Uint8Array, t: number, flags: WildFlags): number {
  const start = p;
  for (; at(pattern, p) !== NUL; t += 1, p += 1) {
    let pCh = at(pattern, p);
    let tCh = at(text, t);
    if (tCh === NUL && pCh !== STAR) return WM_ABORT_ALL;
    if (flags.fold && isUpper(tCh)) tCh = toLower(tCh);
    if (flags.fold && isUpper(pCh)) pCh = toLower(pCh);
    switch (pCh) {
      case BACKSLASH:
        // A literal match with the next byte (not case folded, as in git). A trailing `\`
        // compares NUL against a byte that isn't one, so it never matches.
        p += 1;
        if (tCh !== at(pattern, p)) return WM_NOMATCH;
        continue;
      case QUESTION:
        if (flags.pathname && tCh === SLASH) return WM_NOMATCH;
        continue;
      case STAR: {
        let matchSlash: boolean;
        p += 1;
        if (at(pattern, p) === STAR) {
          const prev = p;
          do p += 1;
          while (at(pattern, p) === STAR);
          if (!flags.pathname) {
            matchSlash = true;
          } else if (
            (prev - start < 2 || at(pattern, prev - 2) === SLASH) &&
            (at(pattern, p) === NUL || at(pattern, p) === SLASH || (at(pattern, p) === BACKSLASH && at(pattern, p + 1) === SLASH))
          ) {
            // `**/` matching no folder at all: go on with the rest of the pattern here.
            if (at(pattern, p) === SLASH && dowild(pattern, p + 1, text, t, flags) === WM_MATCH) return WM_MATCH;
            matchSlash = true;
          } else {
            matchSlash = false;
          }
        } else {
          matchSlash = !flags.pathname;
        }
        if (at(pattern, p) === NUL) {
          // A trailing `**` matches everything; a trailing `*`, only what has no more slashes.
          if (!matchSlash && text.indexOf(SLASH, t) !== -1) return WM_ABORT_TO_STARSTAR;
          return WM_MATCH;
        }
        if (!matchSlash && at(pattern, p) === SLASH) {
          // One `*` before a `/` matches the rest of this folder name.
          const slash = text.indexOf(SLASH, t);
          if (slash === -1) return WM_ABORT_ALL;
          t = slash;
          break;
        }
        for (;;) {
          if (tCh === NUL) break;
          // Skip ahead to the next occurrence of a literal that follows the star.
          const next = at(pattern, p);
          if (!isGlobSpecial(next)) {
            const literal = flags.fold && isUpper(next) ? toLower(next) : next;
            while ((tCh = at(text, t)) !== NUL && (matchSlash || tCh !== SLASH)) {
              if (flags.fold && isUpper(tCh)) tCh = toLower(tCh);
              if (tCh === literal) break;
              t += 1;
            }
            if (tCh !== literal) return matchSlash ? WM_ABORT_ALL : WM_ABORT_TO_STARSTAR;
          }
          const matched = dowild(pattern, p, text, t, flags);
          if (matched !== WM_NOMATCH) {
            if (!matchSlash || matched !== WM_ABORT_TO_STARSTAR) return matched;
          } else if (!matchSlash && tCh === SLASH) {
            return WM_ABORT_TO_STARSTAR;
          }
          t += 1;
          tCh = at(text, t);
        }
        return WM_ABORT_ALL;
      }
      case OPEN: {
        p += 1;
        pCh = at(pattern, p);
        if (pCh === CARET) pCh = BANG;
        const negated = pCh === BANG;
        if (negated) {
          p += 1;
          pCh = at(pattern, p);
        }
        let prevCh = NUL;
        let matched = false;
        do {
          if (pCh === NUL) return WM_ABORT_ALL;
          if (pCh === BACKSLASH) {
            p += 1;
            pCh = at(pattern, p);
            if (pCh === NUL) return WM_ABORT_ALL;
            if (tCh === pCh) matched = true;
          } else if (pCh === DASH && prevCh !== NUL && at(pattern, p + 1) !== NUL && at(pattern, p + 1) !== CLOSE) {
            p += 1;
            pCh = at(pattern, p);
            if (pCh === BACKSLASH) {
              p += 1;
              pCh = at(pattern, p);
              if (pCh === NUL) return WM_ABORT_ALL;
            }
            if (tCh <= pCh && tCh >= prevCh) matched = true;
            else if (flags.fold && isLower(tCh)) {
              const upper = toUpper(tCh);
              if (upper <= pCh && upper >= prevCh) matched = true;
            }
            pCh = NUL; // so the next `-` isn't a range
          } else if (pCh === OPEN && at(pattern, p + 1) === COLON) {
            p += 2;
            const nameStart = p;
            while ((pCh = at(pattern, p)) !== NUL && pCh !== CLOSE) p += 1;
            if (pCh === NUL) return WM_ABORT_ALL;
            const length = p - nameStart - 1;
            if (length < 0 || at(pattern, p - 1) !== COLON) {
              // No `:]`: the `[` is an ordinary member, and the class goes on after it.
              p = nameStart - 2;
              pCh = OPEN;
              if (tCh === pCh) matched = true;
            } else {
              const test = POSIX_CLASSES.get(Buffer.from(pattern.subarray(nameStart, nameStart + length)).toString("latin1"));
              if (test === undefined) return WM_ABORT_ALL;
              if (test(tCh, flags.fold)) matched = true;
              pCh = NUL;
            }
          } else if (tCh === pCh) {
            matched = true;
          }
          prevCh = pCh;
          p += 1;
          pCh = at(pattern, p);
        } while (pCh !== CLOSE);
        if (matched === negated || (flags.pathname && tCh === SLASH)) return WM_NOMATCH;
        continue;
      }
      default:
        if (tCh !== pCh) return WM_NOMATCH;
        continue;
    }
  }
  return at(text, t) !== NUL ? WM_NOMATCH : WM_MATCH;
}

const wildmatch = (pattern: Uint8Array, text: Uint8Array, flags: WildFlags): boolean => dowild(pattern, 0, text, 0, flags) === WM_MATCH;

/** git's `fspathncmp` over bytes: equal, folding ASCII case when asked. */
function sameBytes(a: Uint8Array, aStart: number, b: Uint8Array, bStart: number, length: number, fold: boolean): boolean {
  for (let index = 0; index < length; index += 1) {
    const x = at(a, aStart + index);
    const y = at(b, bStart + index);
    if (x !== y && !(fold && toLower(x) === toLower(y))) return false;
  }
  return true;
}

/** dir.c's `simple_length`: bytes before the first `*`, `?`, `[`, or `\`. */
function simpleLength(bytes: Uint8Array): number {
  let length = 0;
  while (length < bytes.length && bytes[length] !== NUL && !isGlobSpecial(bytes[length] ?? NUL)) length += 1;
  return length;
}

/** Whether a rule matches a path (UTF-8, relative to the rule's folder), directory or not aside. */
function ruleMatches(rule: IgnoreRule, path: Uint8Array): boolean {
  const { glob, literalPrefix: prefix, foldCase: fold } = rule;
  if (!rule.anchored) {
    // dir.c's `match_basename`: the last name only.
    const base = path.lastIndexOf(SLASH) + 1;
    const baseLength = path.length - base;
    if (prefix === glob.length) return glob.length === baseLength && sameBytes(glob, 0, path, base, baseLength, fold);
    if (glob[0] === STAR && simpleLength(glob.subarray(1)) === glob.length - 1) {
      // `*literal`: a suffix compare.
      return glob.length - 1 <= baseLength && sameBytes(glob, 1, path, path.length - (glob.length - 1), glob.length - 1, fold);
    }
    return wildmatch(glob, path.subarray(base), { pathname: false, fold });
  }
  // dir.c's `match_pathname`: the whole path, `*` and `?` within a name.
  if (prefix > 0) {
    if (prefix > path.length || !sameBytes(glob, 0, path, 0, prefix, fold)) return false;
    if (glob.length === prefix && path.length === prefix) return true;
    // One byte of the prefix is kept so wildmatch can tell where a folder name starts.
    return wildmatch(glob.subarray(prefix - 1), path.subarray(prefix - 1), { pathname: true, fold });
  }
  return wildmatch(glob, path, { pathname: true, fold });
}

/** dir.c's `trim_trailing_spaces`: trailing spaces go unless the first of them is escaped. */
function trimTrailingSpaces(line: string): string {
  let lastSpace = -1;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === " ") {
      if (lastSpace === -1) lastSpace = index;
    } else if (char === "\\") {
      index += 1;
      if (index >= line.length) return line;
      lastSpace = -1;
    } else {
      lastSpace = -1;
    }
  }
  return lastSpace === -1 ? line : line.slice(0, lastSpace);
}

/** Parse a file in gitignore syntax. Blank lines, comments, and patterns that can't match anything are skipped. */
export function parseIgnore(text: string, options: { readonly caseInsensitive?: boolean } = {}): IgnoreRule[] {
  const foldCase = options.caseInsensitive ?? FOLD_CASE;
  const rules: IgnoreRule[] = [];
  (text.startsWith("\uFEFF") ? text.slice(1) : text).split("\n").forEach((raw, index) => {
    if (raw === "" || raw.startsWith("#")) return;
    // One CR before the newline goes; then, as a C string, the line ends at a NUL.
    const withoutCr = raw.replace(/\r$/, "");
    const nul = withoutCr.indexOf("\0");
    let line = trimTrailingSpaces(nul === -1 ? withoutCr : withoutCr.slice(0, nul));
    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1);
    }
    // Exactly one trailing `/` marks a folder pattern, escaped or not, as in git.
    const dirOnly = line.endsWith("/");
    if (dirOnly) line = line.slice(0, -1);
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    if (line === "") return;
    const glob = Buffer.from(line, "utf8");
    rules.push({ negated, dirOnly, anchored, pattern: line, glob, literalPrefix: simpleLength(glob), foldCase, line: index + 1 });
  });
  return rules;
}

/** The last rule that matches `relative` (a path under the rules' folder), or undefined. */
export function lastIgnoreMatch(rules: readonly IgnoreRule[], relative: string, isDirectory: boolean): IgnoreRule | undefined {
  const bytes = Buffer.from(relative, "utf8");
  for (let index = rules.length - 1; index >= 0; index -= 1) {
    const rule = rules[index];
    if (rule === undefined || (rule.dirOnly && !isDirectory)) continue;
    if (ruleMatches(rule, bytes)) return rule;
  }
  return undefined;
}

// ── Rule files in a folder tree ──────────────────────────────────────────────────

/** One loaded rule file: its rules apply to paths under `base` (workspace-relative, "" for the root). */
interface RuleSource {
  readonly base: string;
  /** How the file is named in a deny ("docs/.cursorignore", "~/.mermaide/.mermaideignore"). */
  readonly display: string;
  readonly rules: readonly IgnoreRule[];
}

/** A family's decision for one path: excluded by the rule of this file, or not. */
export interface IgnoreMatch {
  /** The file whose rule decided ("docs/.mermaideignore"). */
  readonly file: string;
  readonly line: number;
  readonly pattern: string;
}

/** The rules in `sources` (shallowest first) that decide one level of a path; a later source beats an earlier one. */
function levelVerdict(sources: readonly RuleSource[], relative: string, isDirectory: boolean): IgnoreMatch | undefined {
  for (let index = sources.length - 1; index >= 0; index -= 1) {
    const source = sources[index];
    if (source === undefined) continue;
    const below = source.base === "" ? relative : relative.startsWith(`${source.base}/`) ? relative.slice(source.base.length + 1) : undefined;
    if (below === undefined) continue;
    const rule = lastIgnoreMatch(source.rules, below, isDirectory);
    if (rule) return rule.negated ? undefined : { file: source.display, line: rule.line, pattern: rule.pattern };
  }
  return undefined;
}

// ── The Exclusion service ────────────────────────────────────────────────────────

/** A hard-deny exclusion file name, and the connector it's read through (none for `.mermaideignore`). */
export interface ExclusionFileName {
  readonly name: string;
  readonly connector?: string;
}

export type ExclusionResult = { readonly excluded: false } | { readonly excluded: true; readonly reason: string; readonly match: IgnoreMatch };

/** What a tool call does to a path, as the pipeline's exclusion step sees it (the engine's `ToolAction`). */
export interface ExclusionAction {
  readonly kind: string;
  readonly target: string;
  readonly cwd?: string;
}

export interface ExclusionOptions {
  readonly workspace: string;
  /** Runtime credentials and IPC directories that user ignore files cannot admit. */
  readonly protectedPaths?: readonly string[];
  /** Connector exclusion files to read in every folder, besides `.mermaideignore`. Called on each check, so connector changes apply at once. */
  readonly connectorFiles?: () => readonly ExclusionFileName[];
  /** User-level `.mermaideignore` files (`~/.mermaide/.mermaideignore`); their patterns apply from the workspace root. */
  readonly userFiles?: readonly string[];
  /** Where the ripgrep ignore file is written (default: a folder in the temp directory). */
  readonly scratchDir?: string;
  /** How long a workspace walk (excluded paths, nested exclusion files) is reused. Default 2 s. */
  readonly walkTtlMs?: number;
  /** At most this many entries are walked; past it the walk stops and says so. Default 200,000. */
  readonly maxWalkEntries?: number;
  readonly home?: string;
  readonly log?: (message: string, data: Readonly<Record<string, unknown>>) => void;
  readonly now?: () => number;
}

/** What one walk of the workspace found. */
interface WalkResult {
  readonly at: number;
  /** Excluded files and folders (real absolute paths); nothing inside an excluded folder is listed. */
  readonly paths: readonly string[];
  /** Every hard-deny rule source in the workspace, shallowest first, with the user files first. */
  readonly sources: readonly RuleSource[];
  readonly truncated: boolean;
}

interface CachedFile {
  readonly key: string;
  readonly rules: readonly IgnoreRule[];
}


/**
 * The Exclusion service. `excluded` is the hard deny (`.mermaideignore` and connector files);
 * `ignored` adds `.gitignore` for search, index, and `#Folder` scope. `check` is the tool
 * pipeline's first step (the engine's `ExclusionCheck`).
 */
export class Exclusion {
  readonly workspace: string;
  readonly #real: string;
  readonly #options: ExclusionOptions;
  readonly #files = new Map<string, CachedFile>();
  readonly #home: string;
  #walk: WalkResult | undefined;
  #admissionIncomplete = false;
  #ignoreFile: { readonly path: string; readonly text: string } | undefined;

  constructor(options: ExclusionOptions) {
    this.#options = options;
    this.workspace = path.resolve(options.workspace);
    this.#real = canonicalPath(this.workspace);
    this.#home = options.home ?? os.homedir();
  }

  /** The hard-deny file names in force now: `.mermaideignore`, then the connectors' files. */
  fileNames(): ExclusionFileName[] {
    const seen = new Set<string>([MERMAIDE_IGNORE]);
    const names: ExclusionFileName[] = [{ name: MERMAIDE_IGNORE }];
    for (const file of this.#options.connectorFiles?.() ?? []) {
      if (seen.has(file.name) || file.name.includes("/") || file.name.includes(path.sep)) continue;
      seen.add(file.name);
      names.push(file);
    }
    return names;
  }

  /** Forget the last walk (the watcher calls this when files change). */
  invalidate(): void {
    this.#walk = undefined;
  }

  /** The pipeline's exclusion step: a read or write of an excluded path is a hard deny. Other actions pass. */
  check(action: ExclusionAction): ExclusionResult {
    if (action.kind !== "read" && action.kind !== "write") return { excluded: false };
    return this.excluded(path.resolve(action.cwd ?? this.workspace, action.target));
  }

  /**
   * Whether an absolute path is excluded (hard deny). The path is checked as written, resolved
   * through symlinks, and where a dangling symlink points, so a link can't reach around a rule.
   */
  excluded(absolute: string): ExclusionResult {
    for (const candidate of this.#candidates(absolute)) {
      const protectedRoot = this.#options.protectedPaths?.find((root) => { const relative = path.relative(canonicalPath(root), candidate); return relative === "" || relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative); });
      if (protectedRoot) return { excluded: true, reason: "private runtime path", match: { file: "Core runtime protection", line: 0, pattern: protectedRoot } };
      const match = this.#excludedBy(candidate, this.fileNames());
      if (match) return { excluded: true, reason: `excluded by ${match.file}`, match };
    }
    return { excluded: false };
  }

  /** Whether search, globbing, indexing, and `#Folder` expansion leave a path out: excluded, or ignored by `.gitignore`. */
  ignored(absolute: string): boolean {
    if (this.excluded(absolute).excluded) return true;
    const lexical = path.resolve(absolute);
    // As written, then resolved (`/var` is `/private/var` on macOS).
    return [...new Set([lexical, canonicalPath(lexical)])].some((candidate) => {
      const relative = this.#relative(candidate);
      return relative !== undefined && relative !== "" && this.#decide(relative, this.#isDirectory(candidate), [{ name: ".gitignore" }], [path.join(this.#real, ".git", "info", "exclude")]) !== undefined;
    });
  }

  /**
   * Excluded paths in the workspace as they exist now (real paths; an excluded folder stands for
   * everything in it), for the sandbox's deny-read rules. The walk is reused for `walkTtlMs`.
   */
  excludedPaths(): readonly string[] {
    return [...new Set([...this.#walked().paths, ...(this.#options.protectedPaths ?? []).map((root) => canonicalPath(root))])];
  }

  /**
   * ripgrep `--ignore-file` arguments: every hard-deny rule in the workspace rewritten from the
   * workspace root, so a search run from the root skips excluded files. Results are still
   * filtered with `excluded` (ripgrep merges the rules into one list, where a later `!` could
   * re-include across families). Empty when nothing is excluded.
   */
  ripgrepIgnoreFiles(): readonly string[] {
    const { sources } = this.#walked();
    const lines: string[] = [];
    for (const source of sources) {
      const prefix = source.base === "" ? "" : `/${source.base.replace(/[\\*?[\]!# ]/g, "\\$&")}`;
      for (const rule of source.rules) {
        const where = rule.anchored ? `${prefix}/${rule.pattern}` : prefix === "" ? rule.pattern : `${prefix}/**/${rule.pattern}`;
        lines.push(`${rule.negated ? "!" : ""}${where}${rule.dirOnly ? "/" : ""}`);
      }
    }
    if (lines.length === 0) return [];
    const text = `${lines.join("\n")}\n`;
    if (this.#ignoreFile?.text !== text) {
      const dir = this.#options.scratchDir ?? path.join(os.tmpdir(), `mermaide-exclusion-${process.getuid?.() ?? "user"}`);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, `${Buffer.from(this.#real).toString("base64url").slice(-48)}.ignore`);
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, text, { mode: 0o600 });
      renameSync(temp, file);
      this.#ignoreFile = { path: file, text };
    }
    return [this.#ignoreFile.path];
  }

  // ── internals ──

  #candidates(absolute: string): string[] {
    const lexical = path.resolve(absolute);
    const out = [lexical, canonicalPath(lexical)];
    // A dangling symlink: where it would lead once the target exists.
    let current = lexical;
    for (let hops = 0; hops < 40; hops += 1) {
      let link: string;
      try {
        if (!lstatSync(current).isSymbolicLink()) break;
        link = readlinkSync(current);
      } catch {
        break;
      }
      current = path.resolve(path.dirname(current), link);
      out.push(canonicalPath(current));
    }
    return [...new Set(out)];
  }

  /**
   * Workspace-relative ("/"-separated) when the path is in the workspace as written: through the
   * root as given, or its canonical path under any spelling (`/var`, an 8.3 short name). Where the
   * file system ignores case, so does this (`/Users/Me/Project` is `/users/me/project`).
   */
  #relative(absolute: string): string | undefined {
    return lexicalRelative(this.workspace, absolute) ?? pathBelow(this.#real, absolute);
  }

  #isDirectory(absolute: string): boolean {
    try {
      return statSync(absolute).isDirectory();
    } catch {
      return false;
    }
  }

  #excludedBy(absolute: string, names: readonly ExclusionFileName[]): IgnoreMatch | undefined {
    const relative = this.#relative(absolute);
    if (relative === undefined || relative === "") return undefined;
    const isDirectory = this.#isDirectory(absolute);
    // Each family on its own; the first that excludes decides.
    for (const name of names) {
      const match = this.#decide(relative, isDirectory, [name], name.name === MERMAIDE_IGNORE ? (this.#options.userFiles ?? []) : []);
      if (match) return match;
    }
    return undefined;
  }

  /** One family's decision for a workspace-relative path, level by level from the root: an excluded folder excludes everything in it. */
  #decide(relative: string, isDirectory: boolean, names: readonly ExclusionFileName[], rootFiles: readonly string[]): IgnoreMatch | undefined {
    const segments = relative.split("/");
    const sources: RuleSource[] = rootFiles.flatMap((file) => this.#rootSource(file));
    for (let depth = 0; depth < segments.length; depth += 1) {
      const folder = segments.slice(0, depth).join("/");
      for (const name of names) {
        const source = this.#source(folder, name.name);
        if (source) sources.push(source);
      }
      const level = segments.slice(0, depth + 1).join("/");
      const match = levelVerdict(sources, level, depth < segments.length - 1 || isDirectory);
      if (match) return match;
    }
    return undefined;
  }

  #rootSource(file: string): RuleSource[] {
    const rules = this.#rules(file);
    if (rules.length === 0) return [];
    const home = pathBelow(this.#home, file);
    const display = home !== undefined ? `~/${home}` : (lexicalRelative(this.#real, file) ?? file);
    return [{ base: "", display, rules }];
  }

  #source(folder: string, name: string): RuleSource | undefined {
    const file = path.join(this.#real, ...(folder === "" ? [] : folder.split("/")), name);
    const rules = this.#rules(file);
    return rules.length === 0 ? undefined : { base: folder, display: folder === "" ? name : `${folder}/${name}`, rules };
  }

  /** A rule file's rules, cached by size and modification time. A missing or unreadable file has none. */
  #rules(file: string): readonly IgnoreRule[] {
    let key: string;
    try {
      const info = statSync(file);
      if (!info.isFile()) { this.#admissionIncomplete = true; return []; }
      key = `${info.size}:${info.mtimeMs}:${info.ino}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.#admissionIncomplete = true;
      this.#files.delete(file);
      return [];
    }
    const cached = this.#files.get(file);
    if (cached?.key === key) return cached.rules;
    let rules: IgnoreRule[] = [];
    try {
      rules = parseIgnore(readFileSync(file, "utf8"));
    } catch (error) {
      this.#admissionIncomplete = true;
      this.#options.log?.("an exclusion file can't be read; its rules are skipped", { file, err: error });
    }
    this.#files.set(file, { key, rules });
    return rules;
  }

  #walked(): WalkResult {
    const now = (this.#options.now ?? Date.now)();
    if (this.#walk && now - this.#walk.at < (this.#options.walkTtlMs ?? 2_000)) return this.#walk;
    this.#walk = this.#walkNow(now);
    return this.#walk;
  }

  /** Walk the workspace (never `.git`, never into an excluded folder), collecting excluded paths and the rule files on the way. */
  /** A fresh bounded identity of effective hard-deny rule families, without output content. */
  admissionIdentity(): { readonly identity: string; readonly complete: boolean } {
    this.#files.clear();
    this.#admissionIncomplete = false;
    const walked = this.#walkNow((this.#options.now ?? Date.now)(), true);
    const identity = createHash("sha256").update(JSON.stringify({ families: this.fileNames(), sources: walked.sources, protectedPaths: (this.#options.protectedPaths ?? []).map((root) => canonicalPath(root)).sort() })).digest("hex");
    return { identity, complete: !walked.truncated && !this.#admissionIncomplete };
  }

  #walkNow(at: number, strict = false): WalkResult {
    const names = this.fileNames();
    const max = this.#options.maxWalkEntries ?? 200_000;
    const user = (this.#options.userFiles ?? []).flatMap((file) => this.#rootSource(file));
    const paths: string[] = [];
    const allSources: RuleSource[] = [...user];
    let visited = 0;
    let truncated = false;
    // Each family keeps its own chain of sources down the tree.
    const visit = (folder: string, chains: readonly (readonly RuleSource[])[]) => {
      if (truncated) return;
      const next = names.map((name, index) => {
        const source = this.#source(folder, name.name);
        if (source) allSources.push(source);
        const chain = chains[index] ?? [];
        return source ? [...chain, source] : chain;
      });
      let entries: Dirent[];
      try {
        entries = readdirSync(path.join(this.#real, ...(folder === "" ? [] : folder.split("/"))), { withFileTypes: true });
      } catch {
        if (strict) truncated = true;
        return;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        if (entry.name === ".git") continue;
        visited += 1;
        if (visited > max) {
          truncated = true;
          this.#options.log?.("the exclusion walk stopped early; excluded files further in aren't masked in the sandbox", { workspace: this.#real, entries: max });
          return;
        }
        const relative = folder === "" ? entry.name : `${folder}/${entry.name}`;
        const isDirectory = entry.isDirectory();
        if (next.some((chain) => levelVerdict(chain, relative, isDirectory) !== undefined)) {
          const found = path.join(this.#real, ...relative.split("/"));
          paths.push(found);
          // The sandbox checks resolved paths: an excluded symlink's target is masked too.
          // Only inside the workspace: a link to `/` mustn't take the whole system away.
          if (entry.isSymbolicLink()) {
            const target = canonicalPath(found);
            if (target !== this.#real && this.#relative(target) !== undefined) paths.push(target);
          }
          continue;
        }
        if (isDirectory) visit(relative, next);
      }
    };
    // Rule files can sit in any folder, so the walk goes on even where no rules apply yet.
    visit("", names.map((name) => (name.name === MERMAIDE_IGNORE ? user : [])));
    return { at, paths, sources: allSources, truncated };
  }
}
