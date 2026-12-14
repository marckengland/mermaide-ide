import { TodoItem, type SessionId, type TodoItem as TodoItemType } from "@mermaide/protocol";
import { z } from "zod";
import type { Db } from "./database.ts";
import { guarded } from "./errors.ts";

/** A session's todo list as stored (migration 9). */
export interface TodoRecord {
  readonly items: readonly TodoItemType[];
  readonly updatedAt: string;
}

export interface TodoStore {
  get(sessionId: SessionId): TodoRecord | undefined;
  /** Replace the session's list. */
  set(sessionId: SessionId, items: readonly TodoItemType[], at: string): void;
}

const Row = z.object({ items: z.string(), updated_at: z.string() });
const Items = z.array(TodoItem);

export function createTodoStore(db: Db): TodoStore {
  const select = db.prepare("SELECT items, updated_at FROM session_todos WHERE session_id = ?");
  const upsert = db.prepare("INSERT INTO session_todos (session_id, items, updated_at) VALUES (?, ?, ?) ON CONFLICT (session_id) DO UPDATE SET items = excluded.items, updated_at = excluded.updated_at");
  return {
    get(sessionId) {
      const row: unknown = guarded("read todos", () => select.get(sessionId));
      if (row === undefined) return undefined;
      const parsed = Row.parse(row);
      return { items: Items.parse(JSON.parse(parsed.items)), updatedAt: parsed.updated_at };
    },
    set(sessionId, items, at) {
      guarded("write todos", () => upsert.run(sessionId, JSON.stringify(items), at));
    },
  };
}
