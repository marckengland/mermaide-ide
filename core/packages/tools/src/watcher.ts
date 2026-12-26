// The Core's file watcher (design: "Event-driven": `@parcel/watcher`, the watcher Code-OSS uses;
// FSEvents on macOS, inotify on Linux, nothing polled while idle, R41.6). It starts on first use
// and watches the workspace for the Core's lifetime.
//
// Its first job: a shell command can change any file, and review only sees the files a tool
// call reports (task 3.5). The shell tool opens a `ChangeWindow` before the command starts and
// finishes it after the command exits. Shell review combines those events with a comparison
// against the command's shadow Git baseline, since deliveries can be incomplete. Events arrive a
// little after the write (FSEvents' latency, parcel's debounce), so `finish` waits until the
// workspace has been quiet for `quietMs`, at most `maxWaitMs`. Other writers in the same window
// (the user's editor, another session) are counted too; review diffs against the checkpoint, so
// that shows their change under this turn rather than losing the shell's. What the sandbox
// itself puts on the host (on Linux, bwrap's mount targets for missing protected paths, such as
// an empty `.mermaide/lock.json` while a command runs) isn't anyone's edit: `isArtifact` skips it.
//
// Later users: hooks' PostFile* triggers for agent edits (4.5) and the write guard (R26.3)
// subscribe with `onChange`.
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { pathBelow } from "@mermaide/policy";

type ParcelWatcher = typeof import("@parcel/watcher");
type Subscription = import("@parcel/watcher").AsyncSubscription;

export type FileEventType = "create" | "update" | "delete";
export interface FileEvent {
  /** Workspace-relative, forward slashes. */
  readonly path: string;
  readonly type: FileEventType;
}

export interface ChangeWindow {
  /** Wait for the workspace to go quiet, then return the files that changed since the window opened, sorted. */
  finish(): Promise<string[]>;
  /** Stop without waiting (the command didn't run). */
  cancel(): void;
}

export interface FileWatcherOptions {
  readonly root: string;
  /** Globs (relative to the root) the watcher skips: `.git` and `node_modules` by default. */
  readonly ignore?: readonly string[];
  readonly quietMs?: number;
  readonly maxWaitMs?: number;
  /**
   * Host paths that change without being edits, by absolute path: the sandbox's mount targets
   * for missing protected paths (`Sandbox.isHostArtifact`). Their events reach no window and no
   * listener. Asked when an event arrives.
   */
  readonly isArtifact?: (file: string) => boolean;
  /** Where a watcher failure is reported. */
  readonly log?: (message: string, data: Record<string, unknown>) => void;
}

export const DEFAULT_WATCH_IGNORE = [".git", "**/node_modules"];

let parcel: Promise<ParcelWatcher> | undefined;
/**
 * Loaded on first use. Its JavaScript is bundled into the Core; it loads its native addon from
 * the per-platform package (`@parcel/watcher-<platform>-<arch>`), which the bundled Core ships
 * next to mermaide.mjs.
 */
function loadParcelSafely(): Promise<ParcelWatcher> {
  parcel ??= import("@parcel/watcher").then((module: ParcelWatcher & { readonly default?: ParcelWatcher }) => module.default ?? module);
  return parcel;
}

interface OpenWindow {
  readonly files: Set<string>;
}

export class FileWatcher {
  readonly root: string;
  readonly #ignore: readonly string[];
  readonly #quietMs: number;
  readonly #maxWaitMs: number;
  readonly #log: (message: string, data: Record<string, unknown>) => void;
  readonly #isArtifact: (file: string) => boolean;
  #subscription: Promise<Subscription | undefined> | undefined;
  #lastEventAt = 0;
  readonly #windows = new Set<OpenWindow>();
  readonly #listeners = new Set<(events: readonly FileEvent[]) => void>();
  #closed = false;

  constructor(options: FileWatcherOptions) {
    this.root = options.root;
    this.#ignore = options.ignore ?? DEFAULT_WATCH_IGNORE;
    this.#quietMs = options.quietMs ?? 200;
    this.#maxWaitMs = options.maxWaitMs ?? 2_000;
    this.#log = options.log ?? (() => undefined);
    this.#isArtifact = options.isArtifact ?? (() => false);
  }

  /** Start watching, once. Resolves when events are flowing; a watcher that can't start is logged and gives no events. */
  start(): Promise<boolean> {
    this.#subscription ??= loadParcelSafely()
      .then((watcher) =>
        watcher.subscribe(
          this.root,
          (error, events) => {
            if (error) return this.#log("file watcher error", { err: error.message, root: this.root });
            this.#deliver(events);
          },
          { ignore: [...this.#ignore] },
        ),
      )
      .catch((error: unknown) => {
        this.#log("the file watcher couldn't start, so shell review has no watcher events", { err: error instanceof Error ? error.message : String(error), root: this.root });
        return undefined;
      });
    return this.#subscription.then((subscription) => subscription !== undefined);
  }

  /** Listen to every batch of events. Returns the unsubscribe function. */
  onChange(listener: (events: readonly FileEvent[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  // Standalone commands can have no shadow Git checkpoint. FSEvents can lose
  // entire batches even then. Compare metadata at the two boundaries only,
  // without reading file contents, following links or polling while idle.
  async #metadata(root: string): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    const dirs = [""];
    while (dirs.length) {
      const dir = dirs.pop()!;
      const folder = path.join(root, dir);
      if (await realpath(folder) !== folder) throw new Error("Workspace folder changed during shell review.");
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.name === ".git" || this.#ignore.some((pattern) => path.matchesGlob(rel, pattern))) continue;
        const absolute = path.join(root, rel);
        if (this.#isArtifact(absolute)) continue;
        if (entry.isDirectory()) {
          dirs.push(rel);
          continue;
        }
        const stat = await lstat(absolute, { bigint: true });
        files.set(rel, [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"));
      }
    }
    return files;
  }

  /** Open a window: the files that change until `finish`. Starts the watcher if needed. */
  async open(options: { readonly standaloneShell?: boolean } = {}): Promise<ChangeWindow> {
    const watching = await this.start();
    const root = options.standaloneShell && process.platform === "darwin" ? await realpath(this.root) : undefined;
    const before = root && await this.#metadata(root);
    const window: OpenWindow = { files: new Set() };
    if ((watching || before) && !this.#closed) this.#windows.add(window);
    return {
      finish: async () => {
        if (!this.#windows.has(window)) return [...window.files].sort();
        const started = Date.now();
        for (;;) {
          const quietFor = Date.now() - Math.max(this.#lastEventAt, started);
          if (quietFor >= this.#quietMs || Date.now() - started >= this.#maxWaitMs || this.#closed) break;
          await new Promise((resolve) => setTimeout(resolve, Math.max(10, this.#quietMs - quietFor)));
        }
        this.#windows.delete(window);
        if (root && before) {
          const after = await this.#metadata(root);
          for (const [file, stamp] of after) {
            // A delayed batch can contain earlier commands' edits. Only remove
            // events with identical identity and timestamps at both boundaries.
            if (before.get(file) === stamp) window.files.delete(file);
            else window.files.add(file);
          }
          for (const file of before.keys()) if (!after.has(file)) window.files.add(file);
        }
        // Folders aren't reviewable: the files in them have their own events.
        const files = await Promise.all([...window.files].map(async (file) => ((await lstat(path.join(this.root, file)).catch(() => undefined))?.isDirectory() ? null : file)));
        return files.filter((file): file is string => file !== null).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      },
      cancel: () => void this.#windows.delete(window),
    };
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#windows.clear();
    const subscription = await this.#subscription;
    await subscription?.unsubscribe().catch(() => undefined);
  }

  #deliver(events: readonly { readonly path: string; readonly type: FileEventType }[]): void {
    const relative: FileEvent[] = [];
    for (const event of events) {
      // The watcher may report the root under another spelling (FSEvents reports /private/var for /var).
      const file = pathBelow(this.root, event.path);
      if (file === undefined || file === "") continue;
      if (file === ".git" || file.startsWith(".git/")) continue;
      if (this.#isArtifact(event.path)) continue;
      relative.push({ path: file, type: event.type });
    }
    if (relative.length === 0) return;
    this.#lastEventAt = Date.now();
    for (const window of this.#windows) for (const event of relative) window.files.add(event.path);
    for (const listener of this.#listeners) listener(relative);
  }
}
