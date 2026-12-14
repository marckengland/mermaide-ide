import { SessionId, TurnId, type SessionId as SessionIdType, type TurnId as TurnIdType } from "@mermaide/protocol";
import { z } from "zod";
import type { Db } from "./database.ts";
import { guarded } from "./errors.ts";

/** The shadow-git tree a turn's files are checkpointed at, taken before its first edit (R11.1). */
export interface CheckpointRecord {
  readonly turnId: TurnIdType;
  readonly sessionId: SessionIdType;
  readonly tree: string;
  readonly createdAt: string;
}

/** What the user accepted of a file since the checkpoint. `content` null means "no file". */
export interface ReviewBaseRecord {
  readonly turnId: TurnIdType;
  readonly path: string;
  readonly content: Buffer | null;
  readonly at: string;
}

export interface HunkDecisionRecord {
  readonly turnId: TurnIdType;
  readonly hunkId: string;
  readonly path: string;
  readonly decision: "accepted" | "rejected";
  readonly at: string;
}

/** A rewind the session can still undo (R11.2): what was on disk before it, and the files it restored. */
export interface SessionRevertRecord {
  readonly id: string;
  readonly sessionId: SessionIdType;
  /** The first turn it hid. */
  readonly turnId: TurnIdType;
  readonly safetyTree: string;
  readonly files: readonly string[];
  readonly createdAt: string;
}

const CheckpointRow = z
  .object({ turn_id: TurnId, session_id: SessionId, tree: z.string(), created_at: z.string() })
  .transform((row): CheckpointRecord => ({ turnId: row.turn_id, sessionId: row.session_id, tree: row.tree, createdAt: row.created_at }));
const BaseRow = z
  .object({ turn_id: TurnId, path: z.string(), content: z.instanceof(Buffer).nullable(), at: z.string() })
  .transform((row): ReviewBaseRecord => ({ turnId: row.turn_id, path: row.path, content: row.content, at: row.at }));
const DecisionRow = z
  .object({ turn_id: TurnId, hunk_id: z.string(), path: z.string(), decision: z.enum(["accepted", "rejected"]), at: z.string() })
  .transform((row): HunkDecisionRecord => ({ turnId: row.turn_id, hunkId: row.hunk_id, path: row.path, decision: row.decision, at: row.at }));
const RevertRow = z
  .object({ id: z.string(), session_id: SessionId, turn_id: TurnId, safety_tree: z.string(), files: z.string(), created_at: z.string() })
  .transform(
    (row): SessionRevertRecord => ({ id: row.id, sessionId: row.session_id, turnId: row.turn_id, safetyTree: row.safety_tree, files: z.array(z.string()).parse(JSON.parse(row.files)), createdAt: row.created_at }),
  );

/** Checkpoints, review bases, hunk decisions, and rewinds. Part of the TurnStore, so one transaction covers them with turns. */
export interface CheckpointStore {
  getCheckpoint(turnId: TurnIdType): CheckpointRecord | undefined;
  /** Keeps the first checkpoint of a turn: a second insert for the same turn is ignored. */
  insertCheckpoint(checkpoint: CheckpointRecord): void;
  /** The session's checkpoints, in turn order. */
  checkpointsForSession(sessionId: SessionIdType): CheckpointRecord[];
  reviewBases(turnId: TurnIdType): ReviewBaseRecord[];
  setReviewBase(base: ReviewBaseRecord): void;
  hunkDecisions(turnId: TurnIdType): HunkDecisionRecord[];
  recordHunkDecision(decision: HunkDecisionRecord): void;
  getRevert(sessionId: SessionIdType): SessionRevertRecord | undefined;
  putRevert(revert: SessionRevertRecord): void;
  /** Forget the session's undoable rewind; the turns it hid stay hidden. Returns whether there was one. */
  commitRevert(sessionId: SessionIdType): boolean;
  /** Hide these turns behind a rewind. */
  markReverted(turnIds: readonly TurnIdType[], revertId: string): void;
  /** Show the turns a rewind hid again, and forget it. */
  undoRevert(revert: SessionRevertRecord): void;
}

export function createCheckpointStore(db: Db): CheckpointStore {
  const statements = {
    get: db.prepare("SELECT * FROM checkpoints WHERE turn_id = ?"),
    insert: db.prepare("INSERT OR IGNORE INTO checkpoints (turn_id, session_id, tree, created_at) VALUES (@turnId, @sessionId, @tree, @createdAt)"),
    forSession: db.prepare("SELECT c.* FROM checkpoints c JOIN turns t ON t.id = c.turn_id WHERE c.session_id = ? ORDER BY t.ordinal"),
    bases: db.prepare("SELECT * FROM review_bases WHERE turn_id = ? ORDER BY path"),
    setBase: db.prepare("INSERT INTO review_bases (turn_id, path, content, at) VALUES (@turnId, @path, @content, @at) ON CONFLICT (turn_id, path) DO UPDATE SET content = excluded.content, at = excluded.at"),
    decisions: db.prepare("SELECT * FROM hunk_decisions WHERE turn_id = ? ORDER BY at, hunk_id"),
    decide: db.prepare("INSERT INTO hunk_decisions (turn_id, hunk_id, path, decision, at) VALUES (@turnId, @hunkId, @path, @decision, @at) ON CONFLICT (turn_id, hunk_id) DO UPDATE SET decision = excluded.decision, path = excluded.path, at = excluded.at"),
    getRevert: db.prepare("SELECT * FROM session_reverts WHERE session_id = ?"),
    putRevert: db.prepare(
      `INSERT INTO session_reverts (id, session_id, turn_id, safety_tree, files, created_at) VALUES (@id, @sessionId, @turnId, @safetyTree, @files, @createdAt)
       ON CONFLICT (session_id) DO UPDATE SET id = excluded.id, turn_id = excluded.turn_id, safety_tree = excluded.safety_tree, files = excluded.files, created_at = excluded.created_at`,
    ),
    deleteRevert: db.prepare("DELETE FROM session_reverts WHERE session_id = ?"),
    markReverted: db.prepare("UPDATE turns SET reverted_by = ? WHERE id = ?"),
    unmark: db.prepare("UPDATE turns SET reverted_by = NULL WHERE reverted_by = ?"),
  };
  return {
    getCheckpoint(turnId) {
      return guarded("get checkpoint", () => {
        const row: unknown = statements.get.get(turnId);
        return row === undefined ? undefined : CheckpointRow.parse(row);
      });
    },
    insertCheckpoint(checkpoint) {
      guarded("insert checkpoint", () => statements.insert.run(checkpoint));
    },
    checkpointsForSession(sessionId) {
      return guarded("list checkpoints", () => statements.forSession.all(sessionId).map((row) => CheckpointRow.parse(row)));
    },
    reviewBases(turnId) {
      return guarded("list review bases", () => statements.bases.all(turnId).map((row) => BaseRow.parse(row)));
    },
    setReviewBase(base) {
      guarded("set review base", () => statements.setBase.run(base));
    },
    hunkDecisions(turnId) {
      return guarded("list hunk decisions", () => statements.decisions.all(turnId).map((row) => DecisionRow.parse(row)));
    },
    recordHunkDecision(decision) {
      guarded("record hunk decision", () => statements.decide.run(decision));
    },
    getRevert(sessionId) {
      return guarded("get revert", () => {
        const row: unknown = statements.getRevert.get(sessionId);
        return row === undefined ? undefined : RevertRow.parse(row);
      });
    },
    putRevert(revert) {
      guarded("put revert", () => statements.putRevert.run({ ...revert, files: JSON.stringify(revert.files) }));
    },
    commitRevert(sessionId) {
      return guarded("commit revert", () => statements.deleteRevert.run(sessionId).changes > 0);
    },
    markReverted(turnIds, revertId) {
      guarded("mark reverted turns", () =>
        db.transaction(() => {
          for (const id of turnIds) statements.markReverted.run(revertId, id);
        })(),
      );
    },
    undoRevert(revert) {
      guarded("undo revert", () =>
        db.transaction(() => {
          statements.unmark.run(revert.id);
          statements.deleteRevert.run(revert.sessionId);
        })(),
      );
    },
  };
}
