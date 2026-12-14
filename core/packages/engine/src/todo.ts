// The `todo` tool: the agent's plan for the session as a checklist. Each call replaces the list,
// which is stored per session (migration 9) and sent as a `session.todos` event so the chat can
// show it; `GET /mermaide/v1/sessions/:id/todos` reads it. Goal mode (R2.8) and compaction keep
// it verbatim (design: "Context").
//
// It changes only the session's own record, never the workspace, so its effect is read-only: it
// takes no checkpoint, is safe to re-run after a crash (it replaces the list with the same one),
// and read-only agents (plan) can keep a list too.
import { TodoStatus, type SessionId, type TodoItem, type TodoList } from "@mermaide/protocol";
import type { TodoStore } from "@mermaide/storage";
import { z } from "zod";
import type { EventBus } from "./events.ts";
import type { Tool } from "./turn/tools.ts";

export const TODO_TOOL_NAME = "todo";
const MAX_TODOS = 50;

const TodoArgs = z
  .object({
    todos: z
      .array(z.object({ id: z.string().trim().min(1).max(64).optional(), content: z.string().trim().min(1).max(2000), status: TodoStatus }).strict())
      .max(MAX_TODOS),
  })
  .strict();

const MARK: Record<TodoItem["status"], string> = { pending: "[ ]", in_progress: "[~]", completed: "[x]", cancelled: "[-]" };

/** The list as the model reads it back. */
export const renderTodos = (items: readonly TodoItem[]): string =>
  items.length === 0 ? "The todo list is empty." : items.map((item) => `${MARK[item.status]} ${item.id}. ${item.content}`).join("\n");

export function todoTool(deps: { readonly store: TodoStore; readonly events: Pick<EventBus, "emit">; readonly clock: () => number }): Tool {
  return {
    name: TODO_TOOL_NAME,
    description:
      "Keep a todo list for this session: pass the whole list each time (it replaces the last one). Use it for work with several steps: add the steps, mark one in_progress while you work on it, and mark it completed as soon as it's done. The user sees the list.",
    inputSchema: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          maxItems: MAX_TODOS,
          items: {
            type: "object",
            properties: { id: { type: "string" }, content: { type: "string" }, status: { type: "string", enum: TodoStatus.options } },
            required: ["content", "status"],
            additionalProperties: false,
          },
        },
      },
      required: ["todos"],
      additionalProperties: false,
    },
    effect: "read-only",
    timeoutMs: 5_000,
    // It touches no file, command, or host: nothing for the policy to check.
    permissions: () => [],
    run(args, context) {
      const parsed = TodoArgs.safeParse(args ?? {});
      if (!parsed.success) return Promise.resolve({ output: `The todo tool needs {"todos": [{"content": "…", "status": "pending"}]}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "args"} ${issue.message}`).join("; ")}`, isError: true });
      const items: TodoItem[] = parsed.data.todos.map((todo, index) => ({ id: todo.id ?? String(index + 1), content: todo.content, status: todo.status }));
      const at = new Date(deps.clock()).toISOString();
      deps.store.set(context.sessionId, items, at);
      const list: TodoList = { sessionId: context.sessionId, items, updatedAt: at };
      deps.events.emit({ type: "session.todos", data: list });
      const done = items.filter((item) => item.status === "completed").length;
      return Promise.resolve({ output: `${renderTodos(items)}\n\n(${done} of ${items.length} done)` });
    },
  };
}

/** A session's list, empty before the agent wrote one. */
export function todoList(store: TodoStore, sessionId: SessionId): TodoList {
  const record = store.get(sessionId);
  return { sessionId, items: record ? [...record.items] : [], updatedAt: record?.updatedAt ?? null };
}
