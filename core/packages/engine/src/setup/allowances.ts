// Session-scoped write allowances (R4.6, R10.1). Project setup writes its four drafts without a
// permission card on top of the change review: the setup session gets an allowance for exactly
// those files, for turns that run as the project-setup agent. It lives in memory only (nothing is
// written to permissions.yaml), so a Core restart ends it and the drafts ask like any write.
// An allowance only settles an ask: denials, deny rules, and hard floors still win, and every
// other file, tool, or action goes through the policy as usual.
import path from "node:path";
import { canonicalPath, lexicalRelative } from "@mermaide/policy";
import type { SessionId } from "@mermaide/protocol";
import type { ToolAction } from "../turn/tools.ts";

export interface WriteAllowances {
  /** Whether the session's allowance covers every one of the call's actions. */
  covers(input: { readonly sessionId: SessionId; readonly agent: string; readonly actions: readonly ToolAction[] }): boolean;
}

/** Whether a path, as written, is its own canonical path (no symlink or alias on the way; case aside where the file system ignores it). */
export function isCanonical(lexical: string): boolean {
  return lexicalRelative(canonicalPath(lexical), lexical) === "";
}

interface Grant {
  readonly agent: string;
  readonly files: ReadonlySet<string>;
}

export class SessionWriteAllowances implements WriteAllowances {
  readonly #grants = new Map<SessionId, Grant>();

  /** Let the session's turns running as `agent` write these files (absolute paths) without asking. Replaces an earlier grant. */
  grant(input: { readonly sessionId: SessionId; readonly agent: string; readonly files: readonly string[] }): void {
    this.#grants.set(input.sessionId, { agent: input.agent, files: new Set(input.files.map((file) => canonicalPath(file))) });
  }

  revoke(sessionId: SessionId): void {
    this.#grants.delete(sessionId);
  }

  /** The files a session may write without asking, or none. */
  files(sessionId: SessionId): readonly string[] {
    return [...(this.#grants.get(sessionId)?.files ?? [])];
  }

  covers(input: { readonly sessionId: SessionId; readonly agent: string; readonly actions: readonly ToolAction[] }): boolean {
    const grant = this.#grants.get(input.sessionId);
    if (!grant || grant.agent !== input.agent || input.actions.length === 0) return false;
    const writes = new Set(input.actions.filter((action) => action.kind === "write").map((action) => path.resolve(action.cwd ?? "/", action.target)));
    return input.actions.every((action) => {
      // A relative target without a folder to resolve it against can't be matched safely.
      if (!["write", "read"].includes(action.kind) || (action.cwd === undefined && !path.isAbsolute(action.target))) return false;
      const lexical = path.resolve(action.cwd ?? "/", action.target);
      if (action.kind === "read" && !writes.has(lexical)) return false;
      // No symlink on the way: the file written must be the file granted, not what a link points at.
      return grant.files.has(canonicalPath(lexical)) && isCanonical(lexical);
    });
  }
}
