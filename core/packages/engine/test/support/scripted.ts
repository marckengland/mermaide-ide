// Test support: a scripted model client, simple tools, and an engine on a real SQLite file.
// Used by the unit tests and by the fault-injection worker process.
import { appendFileSync } from "node:fs";
import type { SessionId } from "@mermaide/protocol";
import { createSessionStore, createTodoStore, createTurnStore, migrate, openDatabase, type Db, type TurnStore } from "@mermaide/storage";
import { Engine, type EngineDeps, type ModelClient, type ModelEvent, type ModelRequest, type Tool } from "../../src/index.ts";

export type ScriptStep = readonly ModelEvent[] | ((request: ModelRequest, signal: AbortSignal) => AsyncIterable<ModelEvent>);

export const text = (value: string): ModelEvent => ({ type: "text-delta", text: value });
export const call = (callId: string, name: string, args: unknown = {}): ModelEvent => ({ type: "tool-call", callId, name, args });
export const stop: ModelEvent = { type: "finish", reason: "stop" };
export const toolCalls: ModelEvent = { type: "finish", reason: "tool-calls" };
export const maxTokens: ModelEvent = { type: "finish", reason: "max-tokens" };

/** Resolves when `signal` aborts. */
export const untilAborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });

/** Never resolves. Stands in for a hung provider or tool that ignores cancellation. */
export const forever = (): Promise<never> => new Promise<never>(() => undefined);

async function* play(events: readonly ModelEvent[], signal: AbortSignal): AsyncGenerator<ModelEvent> {
  for (const event of events) {
    if (signal.aborted) return;
    await Promise.resolve();
    yield event;
  }
}

/** Plays one script per model call, in order, and records every request. */
export class ScriptedModel implements ModelClient {
  readonly requests: ModelRequest[] = [];
  readonly #steps: ScriptStep[];

  constructor(steps: readonly ScriptStep[]) {
    this.#steps = [...steps];
  }

  get remaining(): number {
    return this.#steps.length;
  }

  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    this.requests.push(structuredClone(request));
    const step = this.#steps.shift();
    if (!step) throw new Error(`ScriptedModel: no script left for call ${this.requests.length}`);
    return typeof step === "function" ? step(request, signal) : play(step, signal);
  }
}

/** A tool built from a function, with sensible defaults. */
export const tool = (options: Partial<Tool> & Pick<Tool, "name" | "effect" | "run">): Tool => ({
  description: `${options.name} (test tool)`,
  inputSchema: { type: "object" },
  timeoutMs: 5_000,
  ...options,
});

/** A side-effect tool that appends a line to `logPath` each time it runs. */
export const appendTool = (name: string, logPath: string, after?: () => Promise<unknown>): Tool =>
  tool({
    name,
    effect: "side-effect",
    run: async (args, context) => {
      appendFileSync(logPath, `${JSON.stringify({ args, key: context.idempotencyKey })}\n`);
      await after?.();
      return { output: `${name} done` };
    },
  });

export interface Harness {
  readonly db: Db;
  readonly engine: Engine;
  readonly store: TurnStore;
  readonly sessionId: SessionId;
}

/** A migrated database (file or ":memory:"), an engine, and one session. */
export function harness(options: { readonly path?: string; readonly mode?: "autopilot" | "supervised"; readonly sessionId?: SessionId; readonly withTodos?: boolean } & Omit<EngineDeps, "sessions" | "turns">): Harness {
  const { path, mode, sessionId: existing, withTodos, ...deps } = options;
  const db = openDatabase(path ?? ":memory:");
  migrate(db);
  const store = createTurnStore(db);
  const engine = new Engine({ sessions: createSessionStore(db), turns: store, delay: async () => undefined, ...(withTodos ? { todos: createTodoStore(db) } : {}), ...deps });
  if (existing) return { db, engine, store, sessionId: existing };
  const created = engine.createSession({ mode: mode ?? "autopilot" });
  if (!created.ok) throw new Error(created.error.message);
  return { db, engine, store, sessionId: created.value.id };
}
