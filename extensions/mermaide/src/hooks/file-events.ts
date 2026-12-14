// IDE file events for the hooks engine (R5.1; design: "Hooks: Where each trigger comes from").
// `workspace.onDidSaveTextDocument` is PostFileSave, and a `FileSystemWatcher`'s create and
// delete are PostFileCreate and PostFileDelete. The extension sends them to
// `POST /mermaide/v1/hooks/events` (the bridge adds the token; the Core checks Host, Origin, and
// token), batched after a short quiet period and deduplicated, with workspace-relative paths.
// Files outside the workspace and inside `.git/` aren't sent. Kept free of the `vscode` module so
// it's testable; extension.ts feeds it.
import path from "node:path";
import type { FileHookTrigger, RouteId, WebviewCallError } from "@mermaide/protocol";

type Call = (route: RouteId, request: unknown) => Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: WebviewCallError }>;

/** The route takes at most this many events per request. */
const MAX_EVENTS_PER_REQUEST = 500;

/** A workspace file's path relative to the root (forward slashes), or undefined when it isn't one to send. */
export function hookEventPath(root: string, file: string): string | undefined {
  const relative = path.relative(root, file);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  const parts = relative.split(path.sep);
  if (parts[0] === ".git") return undefined;
  return parts.join("/");
}

export class HookFileEventForwarder {
  readonly #call: Call;
  readonly #root: string;
  readonly #debounceMs: number;
  readonly #log: (line: string) => void;
  /** Pending events in arrival order, keyed by trigger and path. */
  readonly #pending = new Map<string, { readonly trigger: FileHookTrigger; readonly path: string }>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #sending: Promise<void> = Promise.resolve();

  constructor(options: { readonly call: Call; readonly root: string; readonly debounceMs?: number; readonly log?: (line: string) => void }) {
    this.#call = options.call;
    this.#root = options.root;
    this.#debounceMs = options.debounceMs ?? 200;
    this.#log = options.log ?? (() => undefined);
  }

  saved(file: string): void {
    this.#add("PostFileSave", file);
  }

  created(file: string): void {
    this.#add("PostFileCreate", file);
  }

  deleted(file: string): void {
    this.#add("PostFileDelete", file);
  }

  /** Send what's pending now. */
  flush(): Promise<void> {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    const events = [...this.#pending.values()];
    this.#pending.clear();
    if (events.length === 0) return this.#sending;
    this.#sending = this.#sending.then(async () => {
      for (let start = 0; start < events.length; start += MAX_EVENTS_PER_REQUEST) {
        const answer = await this.#call("postHookEvents", { body: { events: events.slice(start, start + MAX_EVENTS_PER_REQUEST) } });
        if (!answer.ok) {
          this.#log(`file events weren't sent to the Core's hooks: ${answer.error.message}`);
          return;
        }
      }
    });
    return this.#sending;
  }

  dispose(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#pending.clear();
  }

  #add(trigger: FileHookTrigger, file: string): void {
    const relative = hookEventPath(this.#root, file);
    if (relative === undefined) return;
    this.#pending.set(`${trigger}\0${relative}`, { trigger, path: relative });
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.flush(), this.#debounceMs);
  }
}
