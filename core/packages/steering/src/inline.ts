// `#[[file:<path>]]` references in steering (R4.3, design: "`#[[file:<path>]]`"). A reference
// is replaced by the file's content, resolved relative to the workspace. Each file is inlined
// once per prompt (a later reference says where it already is), references inside inlined files
// are followed to a depth of 3, and a reference back to a file that's being inlined is a loop.
// Every file goes through the read check first (the exclusion list, then the policy's hard floors
// and deny rules), so steering can't pull a credential store or a `.env` file into
// the prompt. A reference that isn't inlined leaves a marker that says why.
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { ExclusionCheck } from "@mermaide/engine";
import { canonicalPath, pathBelow } from "@mermaide/policy";

export const MAX_INLINE_DEPTH = 3;
/** Files bigger than this aren't inlined. */
export const MAX_INLINE_BYTES = 256 * 1024;

const REFERENCE = /#\[\[file:([^\]\r\n]+)\]\]/g;

export type ReadAccess = { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

/** The part of `@mermaide/policy`'s PolicyEngine the read check uses. */
export interface ReadPolicy {
  evaluate(action: { readonly kind: "read"; readonly target: string }): { readonly decision: "allow" | "ask" | "deny"; readonly reason: string };
}

/**
 * The read check for `#[[file:]]` targets: the pipeline's exclusion step (R38, task 4.8), then the
 * permission policy's read decision, hard floors first. Only an allow inlines: steering can't ask
 * the user, so a read that would ask (outside the workspace, or an ask rule) isn't inlined either.
 */
export function policyReadAccess(input: { readonly policy: ReadPolicy; readonly exclusion?: ExclusionCheck }): (absolute: string) => ReadAccess {
  return (absolute) => {
    const excluded = input.exclusion?.check({ kind: "read", target: absolute });
    if (excluded?.excluded) return { allowed: false, reason: excluded.reason };
    const verdict = input.policy.evaluate({ kind: "read", target: absolute });
    if (verdict.decision === "allow") return { allowed: true };
    return { allowed: false, reason: verdict.decision === "deny" ? verdict.reason : `reading it needs approval (${verdict.reason}), and steering can't ask` };
  };
}

export interface InlineOptions {
  readonly workspace: string;
  /** Whether a file may be read into the prompt (absolute path). */
  readonly readAccess: (absolute: string) => ReadAccess;
  /** Secret redaction for inlined content (R10.5), with the workspace-relative path. */
  readonly redact?: (text: string, relative: string) => string;
}

/** A reference that wasn't inlined, as the model sees it in place of the content. */
export const notInlined = (reference: string, why: string): string => `[Mermaide: #[[file:${reference}]] was not inlined: ${why}]`;

const display = (workspace: string, absolute: string): string => pathBelow(workspace, absolute) || absolute;

/** The file's canonical path (the form the policy and the workspace root use), or undefined when it doesn't exist. */
const realpath = (file: string): string | undefined => (existsSync(file) ? canonicalPath(file) : undefined);

/**
 * Resolves references for one prompt. The same instance is used for every section of a prompt,
 * in order, so "inline once" holds across sections: a file an always-included steering file
 * inlined is only pointed to by a later fileMatch one, and the earlier sections never depend on
 * the later ones (which keeps the cached prefix stable).
 */
export class Inliner {
  readonly #options: InlineOptions;
  /** Files inlined so far (real paths), with the workspace-relative name they were inlined as. */
  readonly #inlined = new Map<string, string>();
  readonly problems: string[] = [];

  constructor(options: InlineOptions) {
    this.#options = options;
  }

  /** Resolve the references in a steering file's body. `from` is the steering file (absolute). */
  resolve(text: string, from: string): string {
    const self = realpath(from) ?? path.resolve(from);
    return this.#resolve(text, 1, [self]);
  }

  #resolve(text: string, depth: number, chain: readonly string[]): string {
    return text.replace(REFERENCE, (_match, raw: string) => this.#one(raw.trim(), depth, chain));
  }

  #one(reference: string, depth: number, chain: readonly string[]): string {
    const { workspace } = this.#options;
    if (reference === "") return notInlined(reference, "the path is empty");
    if (depth > MAX_INLINE_DEPTH) return notInlined(reference, `references are followed ${MAX_INLINE_DEPTH} levels deep at most`);
    const lexical = path.resolve(workspace, reference);
    const name = display(workspace, lexical);
    const denied = (candidate: string): string | undefined => {
      const access = this.#options.readAccess(candidate);
      if (access.allowed) return undefined;
      this.problems.push(`${name} wasn't inlined: ${access.reason}`);
      return notInlined(reference, access.reason);
    };
    // The path as written is checked before anything is read, then where a symlink points.
    const deniedAsWritten = denied(lexical);
    if (deniedAsWritten !== undefined) return deniedAsWritten;
    const real = realpath(lexical);
    if (real === undefined) return notInlined(reference, "the file doesn't exist");
    if (real !== lexical) {
      const deniedTarget = denied(real);
      if (deniedTarget !== undefined) return deniedTarget;
    }
    if (chain.includes(real)) return notInlined(reference, `it's a reference loop (${[...chain.map((file) => display(workspace, file)), name].join(" → ")})`);
    const earlier = this.#inlined.get(real);
    if (earlier !== undefined) return `[Mermaide: ${earlier} is inlined above.]`;
    let content: string;
    try {
      const stat = statSync(real);
      if (!stat.isFile()) return notInlined(reference, "it isn't a file");
      if (stat.size > MAX_INLINE_BYTES) return notInlined(reference, `it's over ${MAX_INLINE_BYTES / 1024} KiB`);
      const bytes = readFileSync(real);
      if (bytes.includes(0)) return notInlined(reference, "it's a binary file");
      // CRLF files (a Windows checkout, a Windows editor) inline as LF, like the rest of the prompt.
      content = bytes.toString("utf8").replace(/\r\n/g, "\n");
    } catch (error) {
      return notInlined(reference, `it can't be read (${error instanceof Error ? error.message : String(error)})`);
    }
    this.#inlined.set(real, name);
    const redacted = this.#options.redact ? this.#options.redact(content, name) : content;
    const body = this.#resolve(redacted, depth + 1, [...chain, real]);
    return `<file path="${name}">\n${body.replace(/\n+$/, "")}\n</file>`;
  }
}
