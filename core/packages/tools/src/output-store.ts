import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { estimateTokens } from "@mermaide/engine";
import { relativeInside } from "@mermaide/policy";
import { SessionId } from "@mermaide/protocol";
import { z } from "zod";

export const OUTPUT_HEAD_TOKENS = 2_000;
export const OUTPUT_TAIL_TOKENS = 500;
export const OUTPUT_QUERY_TOKENS = 1_800;
export const OUTPUT_QUERY_BYTES = 1_048_576;
export const OUTPUT_JSON_BYTES = 2_097_152;
const OutputId = z.string().regex(/^out_[a-f0-9]{32}$/);
export const OutputQuery = z.object({
  id: OutputId,
  operation: z.enum(["head", "tail", "grep", "json"]),
  offset: z.number().int().min(0).max(1_073_741_824).optional(),
  limit: z.number().int().min(1).max(OUTPUT_QUERY_BYTES).optional(),
  lines: z.number().int().min(1).max(200).optional(),
  pattern: z.string().min(1).max(256).optional(),
  path: z.string().min(1).max(512).optional(),
}).strict().superRefine((query, context) => {
  if (query.operation === "grep" && query.pattern === undefined) context.addIssue({ code: "custom", message: "grep needs a literal pattern" });
  if (query.operation === "json" && query.path === undefined) context.addIssue({ code: "custom", message: "json needs a property/index path" });
});
export type OutputQuery = z.infer<typeof OutputQuery>;
const AdmissionIdentity = z.object({ identity: z.string().max(1024), complete: z.boolean() }).strict();
const Metadata = z.object({ version: z.literal(1), id: OutputId, sessionId: SessionId, callId: z.string().min(1).max(128), bytes: z.number().int().nonnegative(), sourcePaths: z.array(z.string().max(4096)).max(500), provenanceComplete: z.boolean(), admission: AdmissionIdentity.optional() }).strict();

export interface CaptureToolOutput {
  readonly sessionId: string;
  readonly callId: string;
  readonly output: string;
  readonly sourcePaths?: readonly string[];
  readonly provenanceComplete?: boolean;
  readonly admissionIdentity?: { readonly identity: string; readonly complete: boolean };
}
export interface CapturedToolOutput { readonly output: string; readonly outputId?: string }
export interface OutputQueryResult { readonly text: string; readonly truncated: boolean; readonly nextOffset: number | null }
export interface ToolOutputStoreOptions {
  readonly directory: string;
  readonly workspace: string;
  readonly redact: (text: string, sourcePath?: string) => string;
  readonly readAccess: (absolute: string) => { readonly allowed: boolean };
  readonly estimate?: (text: string) => number;
  readonly admissionIdentity?: () => { readonly identity: string; readonly complete: boolean };
}

export class OutputStoreError extends Error {}
const unavailable = (): OutputStoreError => new OutputStoreError("Stored output is unavailable for this session.");
function privateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) throw unavailable();
  chmodSync(directory, 0o700);
}
function publish(file: string, text: string): void {
  const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try { writeFileSync(temporary, text, { flag: "wx", mode: 0o600 }); linkSync(temporary, file); }
  finally { try { unlinkSync(temporary); } catch { /* A failed write published no file. */ } }
}

/** Session-scoped originals. Neither a model-supplied ID nor a query is a filesystem path. */
export class ToolOutputStore {
  readonly #options: ToolOutputStoreOptions;
  readonly #workspace: string;
  readonly #estimate: (text: string) => number;
  constructor(options: ToolOutputStoreOptions) { this.#options = options; this.#workspace = realpathSync(options.workspace); this.#estimate = options.estimate ?? estimateTokens; }

  #folder(sessionId: string): string {
    if (!SessionId.safeParse(sessionId).success) throw unavailable();
    return path.join(this.#options.directory, createHash("sha256").update(sessionId).digest("hex"));
  }
  #admit(sources: readonly string[]): string[] {
    return [...new Set(sources.flatMap((source) => {
      const lexical = path.resolve(this.#workspace, source);
      if (!relativeInside(this.#workspace, lexical) || !this.#options.readAccess(lexical).allowed) throw new OutputStoreError("The stored output source is unavailable under the current read policy.");
      let canonical: string;
      try { canonical = realpathSync(lexical); } catch { throw new OutputStoreError("The stored output source is unavailable."); }
      const relative = relativeInside(this.#workspace, canonical);
      if (!relative || !this.#options.readAccess(canonical).allowed || !lstatSync(canonical).isFile()) throw new OutputStoreError("The stored output source is unavailable under the current read policy.");
      return [path.relative(this.#workspace, lexical).split(path.sep).join("/"), relative.split(path.sep).join("/")];
    }))];
  }
  #slice(text: string, tokens: number, tail = false): string {
    if (this.#estimate(text) <= tokens) return text;
    let low = 0; let high = text.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      const candidate = tail ? text.slice(-middle) : text.slice(0, middle);
      if (this.#estimate(candidate) <= tokens) low = middle; else high = middle - 1;
    }
    if (tail) { let start = text.length - low; if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start] ?? "")) start++; return text.slice(start); }
    if (low > 0 && /[\uD800-\uDBFF]/.test(text[low - 1] ?? "")) low--;
    return text.slice(0, low);
  }

  admissionIdentity(): { readonly identity: string; readonly complete: boolean } {
    try { const parsed = AdmissionIdentity.safeParse(this.#options.admissionIdentity?.()); return parsed.success ? parsed.data : { identity: "", complete: false }; }
    catch { return { identity: "", complete: false }; }
  }

  async capture(input: CaptureToolOutput): Promise<CapturedToolOutput> {
    const folder = this.#folder(input.sessionId);
    let output = this.#options.redact(input.output);
    for (const source of input.sourcePaths ?? []) output = this.#options.redact(output, source);
    if (this.#estimate(output) <= OUTPUT_HEAD_TOKENS + OUTPUT_TAIL_TOKENS) return { output };
    const sourcePaths = this.#admit(input.sourcePaths ?? []);
    const id = `out_${randomBytes(16).toString("hex")}`;
    const currentAdmission = input.provenanceComplete === false ? this.admissionIdentity() : undefined;
    const admission = currentAdmission ? { identity: currentAdmission.identity, complete: currentAdmission.complete && input.admissionIdentity?.complete === true && currentAdmission.identity === input.admissionIdentity.identity } : undefined;
    const metadata = Metadata.parse({ version: 1, id, sessionId: input.sessionId, callId: input.callId, bytes: Buffer.byteLength(output), sourcePaths, provenanceComplete: input.provenanceComplete ?? true, ...(admission ? { admission } : {}) });
    try {
      privateDirectory(this.#options.directory); privateDirectory(folder);
      publish(path.join(folder, `${id}.txt`), output);
      publish(path.join(folder, `${id}.json`), JSON.stringify(metadata));
    } catch { throw new OutputStoreError("The full tool output could not be stored."); }
    return { outputId: id, output: `${this.#slice(output, OUTPUT_HEAD_TOKENS)}\n\n[Output ${id}: omitted middle; query the full redacted output with output_query.]\n\n${this.#slice(output, OUTPUT_TAIL_TOKENS, true)}` };
  }

  /** Actual committed artifacts, including after restart; limits and corruption fail closed. */
  ids(sessionId: string): readonly string[] {
    const folder = this.#folder(sessionId);
    try { if (lstatSync(this.#options.directory).isSymbolicLink() || lstatSync(folder).isSymbolicLink()) throw unavailable(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw unavailable(); }
    const ids: string[] = [];
    const directory = opendirSync(folder);
    let entries = 0;
    try {
      for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
        if (++entries > 10_000) throw new OutputStoreError("Stored-output inventory exceeds its bounded scan.");
        if (!entry.name.endsWith(".json")) continue;
        const id = entry.name.slice(0, -5);
        if (!OutputId.safeParse(id).success || !entry.isFile()) throw unavailable();
        const fd = openSync(path.join(folder, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (fstatSync(fd).size > 65_536) throw unavailable();
          const metadata = Metadata.parse(JSON.parse(readFileSync(fd, "utf8")));
          const content = lstatSync(path.join(folder, `${id}.txt`));
          if (metadata.id !== id || metadata.sessionId !== sessionId || !content.isFile() || content.size !== metadata.bytes) throw unavailable();
          ids.push(id);
        } finally { closeSync(fd); }
      }
    } catch (error) { if (error instanceof OutputStoreError) throw error; throw unavailable(); }
    finally { directory.closeSync(); }
    return ids.sort();
  }

  async query(sessionId: string, raw: unknown, signal?: AbortSignal): Promise<OutputQueryResult> {
    const parsed = OutputQuery.safeParse(raw);
    if (!parsed.success) throw new OutputStoreError("Invalid stored-output query.");
    const query = parsed.data;
    const folder = this.#folder(sessionId);
    let metadata: z.infer<typeof Metadata>;
    let descriptor: number | undefined;
    try {
      if (lstatSync(this.#options.directory).isSymbolicLink() || lstatSync(folder).isSymbolicLink()) throw unavailable();
      descriptor = openSync(path.join(folder, `${query.id}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      if (!fstatSync(descriptor).isFile() || fstatSync(descriptor).size > 65_536) throw unavailable();
      metadata = Metadata.parse(JSON.parse(readFileSync(descriptor, "utf8")));
      if (metadata.sessionId !== sessionId || metadata.id !== query.id) throw unavailable();
    } catch { throw unavailable(); }
    finally { if (descriptor !== undefined) closeSync(descriptor); descriptor = undefined; }
    const admission = this.admissionIdentity();
    if (this.#options.admissionIdentity && !admission.complete) throw new OutputStoreError("Current output admission rules could not be completely verified.");
    if (!metadata.provenanceComplete) {
      if (!metadata.admission?.complete || !admission?.complete || admission.identity !== metadata.admission.identity) throw new OutputStoreError("The output admission rules changed or could not be verified; this output cannot be queried safely.");
    }
    this.#admit(metadata.sourcePaths);
    if (signal?.aborted) throw new OutputStoreError("Stored-output query stopped.");
    try {
      descriptor = openSync(path.join(folder, `${query.id}.txt`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(descriptor);
      if (!stat.isFile() || stat.size !== metadata.bytes) throw unavailable();
      const limit = query.operation === "json" ? OUTPUT_JSON_BYTES : query.limit ?? 65_536;
      if (query.operation === "json" && stat.size > OUTPUT_JSON_BYTES) throw new OutputStoreError("JSON output exceeds the bounded query size; use head, tail or grep windows.");
      const end = query.operation === "tail" ? Math.min(query.offset ?? stat.size, stat.size) : Math.min((query.offset ?? 0) + limit, stat.size);
      const start = query.operation === "tail" ? Math.max(0, end - limit) : Math.min(query.offset ?? 0, stat.size);
      const buffer = Buffer.alloc(end - start);
      let read = 0;
      while (read < buffer.length) { if (signal?.aborted) throw new OutputStoreError("Stored-output query stopped."); const count = readSync(descriptor, buffer, read, buffer.length - read, start + read); if (count === 0) break; read += count; }
      if (read !== buffer.length) throw unavailable();
      let leading = 0;
      while (leading < buffer.length && (buffer[leading]! & 0xc0) === 0x80) leading++;
      const text = new StringDecoder("utf8").write(buffer.subarray(leading));
      if (query.operation === "json") {
        const tokens = query.path!.match(/(?:^\$)|(?:\.([A-Za-z_$][\w$-]*))|(?:\[(0|[1-9]\d{0,6})\])/g);
        if (!tokens || tokens.join("") !== query.path) throw new OutputStoreError("Only JSON property names and array indexes are supported.");
        let value: unknown = JSON.parse(text);
        for (const token of tokens.slice(1)) {
          const key = token.startsWith(".") ? token.slice(1) : token.slice(1, -1);
          if (["__proto__", "prototype", "constructor"].includes(key)) throw new OutputStoreError("This JSON path is not allowed.");
          if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) throw new OutputStoreError("The JSON path was not found.");
          value = (value as Record<string, unknown>)[key];
        }
        const rendered = this.#options.redact(JSON.stringify(value));
        const bounded = this.#slice(rendered, OUTPUT_QUERY_TOKENS);
        return { text: bounded, truncated: bounded !== rendered, nextOffset: null };
      }
      if (query.operation === "tail") {
        const lines = text.split(String.fromCharCode(10));
        if (lines.at(-1) === "") lines.pop();
        const selected = lines.slice(-(query.lines ?? 40)).join(String.fromCharCode(10));
        const bounded = this.#slice(this.#options.redact(selected), OUTPUT_QUERY_TOKENS, true);
        return { text: bounded, truncated: start > 0 || bounded !== text, nextOffset: start > 0 ? (start + leading < end ? start + leading : start) : null };
      }
      let cursor = 0; let matches = 0; let selected = "";
      for (const line of text.matchAll(/[^\n]*(?:\n|$)/g)) {
        if (line[0] === "") continue;
        if (matches >= (query.lines ?? 40)) break;
        if (query.operation === "grep" && !line[0].includes(query.pattern!)) { cursor += line[0].length; continue; }
        const candidate = selected + line[0];
        const bounded = this.#slice(candidate, OUTPUT_QUERY_TOKENS);
        cursor += Math.max(0, bounded.length - selected.length); selected = bounded; matches++;
        if (bounded !== candidate) break;
      }
      const next = start + leading + (cursor === 0 && text.length === 0 ? read - leading : Buffer.byteLength(text.slice(0, cursor)));
      const redacted = this.#options.redact(selected);
      return { text: this.#slice(redacted, OUTPUT_QUERY_TOKENS), truncated: next < stat.size, nextOffset: next < stat.size ? next : null };
    } catch (error) { if (error instanceof OutputStoreError) throw error; throw unavailable(); }
    finally { if (descriptor !== undefined) closeSync(descriptor); }
  }
}
