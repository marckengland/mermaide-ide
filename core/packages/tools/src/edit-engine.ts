export type EditLayer = "exact" | "line-trimmed" | "whitespace-normalized" | "indentation-flexible" | "escape-normalized" | "trimmed-boundary" | "fuzzy";
export interface EditCandidate { readonly line: number; readonly text: string; readonly similarity: number }
export interface EditAttempt { readonly layer: EditLayer; readonly candidates: number }
export type TextEditResult = { readonly ok: true; readonly text: string; readonly layer: EditLayer; readonly attempts: readonly EditAttempt[] } | { readonly ok: false; readonly reason: string; readonly candidates: readonly EditCandidate[]; readonly attempts: readonly EditAttempt[] };
interface Span { start: number; end: number; text: string; line: number; similarity: number }
const layers: readonly EditLayer[] = ["exact", "line-trimmed", "whitespace-normalized", "indentation-flexible", "escape-normalized", "trimmed-boundary", "fuzzy"];
export function containsEditPlaceholder(text: string): boolean {
  return /(?:\.{3}|…)[ \t]*(?:(?:rest|remainder|existing|unchanged|remaining)[ \t]+(?:of[ \t]+)?(?:the[ \t]+)?(?:code|content|file|implementation)|(?:code|content)[ \t]+(?:unchanged|omitted))|(?:rest|remainder)[ \t]+of[ \t]+(?:the[ \t]+)?(?:code|file)[ \t]*(?:\.{3}|…|unchanged|omitted)/i.test(text);
}
function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  if (Math.max(a.length, b.length) > 4096 || a.length * b.length > 2_000_000) return 0;
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min((next[j - 1] ?? 0) + 1, (row[j] ?? 0) + 1, (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return 1 - (row[b.length] ?? 0) / Math.max(a.length, b.length);
}
function occurrences(text: string, search: string): Span[] {
  const spans: Span[] = []; if (!search) return spans; let line = 1, scanned = 0;
  for (let start = text.indexOf(search); start !== -1; start = text.indexOf(search, start + 1)) {
    for (; scanned < start; scanned++) if (text[scanned] === "\n") line++;
    spans.push({ start, end: start + search.length, text: search, line, similarity: 1 });
    if (spans.length > 10_000) break;
  }
  return spans;
}
const normalized = (text: string) => text.replace(/\r\n/g, "\n");
function dedent(text: string): string {
  const lines = normalized(text).split("\n");
  const amount = Math.min(...lines.filter((line) => line.trim()).map((line) => line.match(/^[ \t]*/)?.[0].length ?? 0));
  return lines.map((line) => line.slice(Number.isFinite(amount) ? amount : 0)).join("\n");
}
function windows(original: string, oldText: string): { spans: Span[]; complete: boolean } {
  let lineCount = 0; for (const character of original) if (character === "\n" && ++lineCount > 10_000) return { spans: [], complete: false };
  const lines = original.split("\n"); const count = normalized(oldText).split("\n").length;
  const spans: Span[] = []; let start = 0, scannedBytes = 0;
  for (let index = 0; index + count <= lines.length; index++) {
    const text = lines.slice(index, index + count).join("\n").replace(/\r$/, "");
    scannedBytes += text.length; if (scannedBytes > 4 * 1024 * 1024) return { spans, complete: false };
    spans.push({ start, end: start + text.length, text, line: index + 1, similarity: 0 });
    start += (lines[index]?.length ?? 0) + 1;
  }
  return { spans, complete: true };
}
function replacementAt(span: Span, oldText: string, newText: string, layer: EditLayer, original: string): string {
  let replacement = newText;
  if (layer !== "exact" && layer !== "escape-normalized") {
    const oldIndent = normalized(oldText).split("\n").find((line) => line.trim())?.match(/^[ \t]*/)?.[0] ?? "";
    const actualIndent = normalized(span.text).split("\n").find((line) => line.trim())?.match(/^[ \t]*/)?.[0] ?? "";
    replacement = normalized(newText).split("\n").map((line) => line.trim() ? actualIndent + (line.startsWith(oldIndent) ? line.slice(oldIndent.length) : line) : line).join("\n");
  }
  return original.includes("\r\n") ? replacement.replace(/\r?\n/g, "\r\n") : replacement;
}
export function applyTextEdit(input: { original: string; oldText: string; newText: string; replaceAll?: boolean; threshold?: number }): TextEditResult {
  const { original, oldText, newText } = input; const attempts: EditAttempt[] = [];
  let windowed: ReturnType<typeof windows> | undefined; const getWindows = () => windowed ??= windows(original, oldText);
  let budget = 8_000_000, limited = false;
  const score = (a: string, b: string): number => { if (a === b) return 1; const cost = a.length * b.length; if (cost > budget || cost > 2_000_000 || Math.max(a.length, b.length) > 4096) { limited = true; return 0; } budget -= cost; return similarity(a, b); };
  const nearest = () => getWindows().spans.slice(0, 2000).map((span) => ({ line: span.line, text: span.text.slice(0, 2000), similarity: score(normalized(span.text), normalized(oldText)) })).sort((a, b) => b.similarity - a.similarity || a.line - b.line).slice(0, 3);
  const fail = (reason: string): TextEditResult => ({ ok: false, reason, candidates: nearest(), attempts });
  if (Math.max(original.length, oldText.length, newText.length) > 32 * 1024 * 1024) return { ok: false, reason: "The edit exceeds the 32 MiB matching limit.", candidates: [], attempts };
  if (!oldText) return fail("The search text is empty; use write or an explicit patch insertion.");
  if (containsEditPlaceholder(newText) && !containsEditPlaceholder(oldText)) return fail("The replacement contains a placeholder for omitted code; supply the complete replacement.");
  const threshold = input.threshold ?? 0.9;
  if (!Number.isFinite(threshold) || threshold < 0.9 || threshold > 1) return fail("The fuzzy similarity threshold must be between 0.9 and 1.");
  for (const layer of layers) {
    let matches: Span[];
    if (layer === "exact") matches = occurrences(original, oldText);
    else if (layer === "escape-normalized") {
      const decoded = oldText.replace(/\\(n|r|t|'|"|\\)/g, (_, escape: string) => ({ n: "\n", r: "\r", t: "\t" }[escape] ?? escape));
      matches = decoded === oldText ? [] : occurrences(original, decoded);
    } else if (layer === "trimmed-boundary") matches = oldText.trim() && oldText.trim() !== oldText ? occurrences(original, oldText.trim()) : [];
    else {
      const transform = layer === "line-trimmed" ? (text: string) => normalized(text).split("\n").map((line) => line.trim()).join("\n") : layer === "whitespace-normalized" ? (text: string) => normalized(text).replace(/\s+/g, "") : layer === "indentation-flexible" ? dedent : normalized;
      const search = transform(oldText);
      const windowed = getWindows(); if (!windowed.complete) return fail("The relaxed matching scan reached its resource bound; use a smaller exact search block.");
      const blocks = windowed.spans;
      matches = blocks.filter((span) => {
        if (span.text.length > Math.max(oldText.length * 2, oldText.length + 128)) return false;
        return layer === "fuzzy" ? blocks.length <= 2000 && score(transform(span.text), search) >= threshold : !!search && transform(span.text) === search;
      });
    }
    if (layer === "fuzzy" && limited) return fail("The fuzzy matching scan reached its computation bound; use a more precise search.");
    attempts.push({ layer, candidates: matches.length });
    if (matches.length > 10_000) return fail("The match set exceeds the 10,000 occurrence limit; narrow the edit.");
    if (!matches.length) continue;
    if (matches.length > 1 && !input.replaceAll) return fail("Ambiguous " + layer + " match: " + matches.length + " candidates; narrow the search or explicitly use replaceAll.");
    if (matches.some((span, index) => index > 0 && span.start < (matches[index - 1]?.end ?? 0))) return fail("The matching blocks overlap; narrow the search.");
    let text = original;
    for (const span of [...matches].reverse()) text = text.slice(0, span.start) + replacementAt(span, oldText, newText, layer, original) + text.slice(span.end);
    return { ok: true, text, layer, attempts };
  }
  return fail("No unique match met the edit policy. The file was not changed.");
}
export interface PatchHunk { readonly context?: string; readonly oldLines: readonly string[]; readonly newLines: readonly string[]; readonly lines: readonly string[]; readonly eof: boolean }
export type PatchOperation = { readonly kind: "add"; readonly path: string; readonly content: string } | { readonly kind: "delete"; readonly path: string } | { readonly kind: "update"; readonly path: string; readonly moveTo?: string; readonly hunks: readonly PatchHunk[] };
function patchPath(value: string): string {
  if (!value || value.includes("\0") || value.includes("\\") || value.startsWith("/") || /^[A-Za-z]:/.test(value) || value.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("Invalid patch path: " + value);
  return value;
}
export function parseCodexPatch(patch: string): PatchOperation[] {
  const lines = normalized(patch).trimEnd().split("\n");
  if (lines[0]?.trim() !== "*** Begin Patch") throw new Error("Invalid patch: The first line of the patch must be '*** Begin Patch'");
  if (lines.at(-1)?.trim() !== "*** End Patch") throw new Error("Invalid patch: The last line of the patch must be '*** End Patch'");
  const operations: PatchOperation[] = []; let index = 1;
  while (index < lines.length - 1) {
    const header = (lines[index++] ?? "").trim();
    if (header.startsWith("*** Add File: ")) {
      const file = patchPath(header.slice(14)); const content: string[] = [];
      while (index < lines.length - 1 && !lines[index]?.trim().startsWith("*** ")) { const line = lines[index++] ?? ""; if (!line.startsWith("+")) throw new Error("Invalid Add File Line: " + line); content.push(line.slice(1)); }
      operations.push({ kind: "add", path: file, content: content.length ? content.join("\n") + "\n" : "" });
    } else if (header.startsWith("*** Delete File: ")) operations.push({ kind: "delete", path: patchPath(header.slice(17)) });
    else if (header.startsWith("*** Update File: ")) {
      const file = patchPath(header.slice(17)); let moveTo: string | undefined;
      if (lines[index]?.startsWith("*** Move to: ")) moveTo = patchPath((lines[index++] ?? "").slice(13));
      const hunks: PatchHunk[] = [];
      while (index < lines.length - 1 && !lines[index]?.trim().startsWith("*** ")) {
        const begin = lines[index] ?? ""; let context: string | undefined;
        if (begin === "@@") index++; else if (begin.startsWith("@@ ")) { context = begin.slice(3); index++; } else if (hunks.length) throw new Error("Invalid patch hunk: expected @@ context marker.");
        const oldLines: string[] = [], newLines: string[] = [], patchLines: string[] = []; let eof = false;
        while (index < lines.length - 1) {
          const line = lines[index] ?? "";
          if (line === "*** End of File") { eof = true; index++; break; }
          if (line.trim().startsWith("*** ") || line === "@@" || line.startsWith("@@ ")) break;
          index++; patchLines.push(line || " ");
          if (line.startsWith(" ")) { oldLines.push(line.slice(1)); newLines.push(line.slice(1)); }
          else if (line.startsWith("-")) oldLines.push(line.slice(1));
          else if (line.startsWith("+")) newLines.push(line.slice(1));
          else if (line === "") { oldLines.push(""); newLines.push(""); }
          else throw new Error("Invalid patch hunk line: " + line);
        }
        if (!oldLines.length && !newLines.length) throw new Error("Update hunk does not contain any lines");
        hunks.push({ ...(context !== undefined ? { context } : {}), oldLines, newLines, lines: patchLines, eof });
      }
      if (!hunks.length) throw new Error("Update file hunk for path '" + file + "' is empty");
      operations.push({ kind: "update", path: file, ...(moveTo ? { moveTo } : {}), hunks });
    } else throw new Error("Unknown line: " + header);
  }
  if (!operations.length) throw new Error("No files were modified.");
  if (operations.length > 1000) throw new Error("The patch exceeds 1,000 file operations.");
  return operations;
}
export type PatchResult = { readonly ok: true; readonly files: Record<string, string | null> } | { readonly ok: false; readonly reason: string; readonly candidates?: readonly EditCandidate[] };

interface PatchLine { text: string; ending: string }
function applyPatchHunks(original: string, hunks: readonly PatchHunk[], file: string): string {
  const lines: PatchLine[] = [];
  const expression = /([^\r\n]*)(\r\n|\r|\n|$)/g;
  for (let match = expression.exec(original); match && match[0]; match = expression.exec(original)) lines.push({ text: match[1] ?? "", ending: match[2] ?? "" });
  const crlf = (original.match(/\r\n/g) ?? []).length, lf = (original.match(/(?<!\r)\n/g) ?? []).length;
  const ending = crlf > lf ? "\r\n" : "\n"; let cursor = 0;
  const transforms = [(text: string) => text, (text: string) => text.trimEnd(), (text: string) => text.trim(), (text: string) => text.trim().replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2010-\u2015]/g, "-").replace(/\u00a0/g, " ")];
  function seek(search: readonly string[], from: number, eof: boolean): number {
    for (const transform of transforms) {
      const matches: number[] = [];
      for (let at = from; at + search.length <= lines.length; at++) {
        if (eof && at + search.length !== lines.length) continue;
        if (search.every((line, offset) => transform(lines[at + offset]?.text ?? "") === transform(line))) matches.push(at);
      }
      if (matches.length > 1) throw new Error("Failed to find unique expected lines in " + file);
      if (matches.length === 1) return matches[0]!;
    }
    throw new Error("Failed to find expected lines in " + file);
  }
  for (const hunk of hunks) {
    if (hunk.context) cursor = seek([hunk.context], cursor, false) + 1;
    const at = hunk.oldLines.length ? seek(hunk.oldLines, cursor, hunk.eof) : hunk.context ? cursor : lines.length;
    let readAt = at;
    const replacement: PatchLine[] = [];
    for (const line of hunk.lines) {
      if (line.startsWith(" ")) { const previous = lines[readAt++]; if (!previous) throw new Error("The patch context extends beyond " + file); replacement.push(previous); }
      else if (line.startsWith("-")) readAt++;
      else if (line.startsWith("+")) replacement.push({ text: line.slice(1), ending });
    }
    lines.splice(at, hunk.oldLines.length, ...replacement); cursor = at + replacement.length;
  }
  if (lines.length && !lines.at(-1)?.ending) lines[lines.length - 1]!.ending = ending;
  return lines.map((line) => line.text + line.ending).join("");
}

export function applyCodexPatch(input: { files: Readonly<Record<string, string>>; patch: string }): PatchResult {
  try {
    const operations = parseCodexPatch(input.patch); const changes: Record<string, string | null> = Object.create(null); const touched = new Set<string>();
    for (const operation of operations) {
      for (const file of [operation.path, ...(operation.kind === "update" && operation.moveTo ? [operation.moveTo] : [])]) { if (touched.has(file)) throw new Error("The patch contains conflicting operations for " + file + "."); touched.add(file); }
      const original = input.files[operation.path];
      if (operation.kind === "add") { if (containsEditPlaceholder(operation.content)) throw new Error("The added file contains a placeholder."); changes[operation.path] = operation.content; }
      else if (original === undefined) throw new Error("Failed to read file to update " + operation.path + ": No such file or directory");
      else if (operation.kind === "delete") changes[operation.path] = null;
      else {
        const text = applyPatchHunks(original, operation.hunks, operation.path);
        if (operation.moveTo) { changes[operation.path] = null; changes[operation.moveTo] = text; } else changes[operation.path] = text;
      }
    }
    return { ok: true, files: changes };
  } catch (error) { return { ok: false, reason: error instanceof Error ? error.message : "The patch cannot be applied." }; }
}
