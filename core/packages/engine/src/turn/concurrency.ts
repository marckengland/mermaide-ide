/** Releases a lock or permit. Calling it more than once has no effect. */
export type Release = () => void;

const once = (fn: () => void): Release => {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
};

interface Waiter {
  readonly mode: "read" | "write";
  readonly grant: (release: Release) => void;
}

/**
 * A fair (first come, first served) async read/write lock.
 * Tool calls that can run in parallel take the read side; the rest take the write side,
 * so they run alone. Because it is fair, a writer waits for earlier readers and blocks
 * later ones, which keeps tool calls in the order the model issued them.
 * Same semantics as the tokio `RwLock` gate in Codex `ToolCallRuntime`.
 */
export class RwLock {
  #readers = 0;
  #writer = false;
  readonly #queue: Waiter[] = [];

  read(): Promise<Release> {
    return this.#acquire("read");
  }

  write(): Promise<Release> {
    return this.#acquire("write");
  }

  #acquire(mode: "read" | "write"): Promise<Release> {
    return new Promise<Release>((grant) => {
      this.#queue.push({ mode, grant });
      this.#drain();
    });
  }

  #drain(): void {
    for (;;) {
      const next = this.#queue[0];
      if (!next || this.#writer) return;
      if (next.mode === "write") {
        if (this.#readers > 0) return;
        this.#queue.shift();
        this.#writer = true;
        next.grant(
          once(() => {
            this.#writer = false;
            this.#drain();
          }),
        );
        return;
      }
      this.#queue.shift();
      this.#readers += 1;
      next.grant(
        once(() => {
          this.#readers -= 1;
          this.#drain();
        }),
      );
    }
  }
}

/** A fair counting semaphore, used for the concurrent-session cap and the tool-process cap. */
export class Semaphore {
  #available: number;
  readonly #queue: ((release: Release) => void)[] = [];

  constructor(permits: number) {
    if (!Number.isInteger(permits) || permits < 1) throw new RangeError(`permits must be a positive integer, got ${permits}`);
    this.#available = permits;
  }

  get available(): number {
    return this.#available;
  }

  /** Take a permit now, or return undefined if none is free. */
  tryAcquire(): Release | undefined {
    if (this.#available === 0 || this.#queue.length > 0) return undefined;
    this.#available -= 1;
    return this.#releaser();
  }

  acquire(): Promise<Release> {
    const now = this.tryAcquire();
    if (now) return Promise.resolve(now);
    return new Promise<Release>((grant) => this.#queue.push(grant));
  }

  #releaser(): Release {
    return once(() => {
      const next = this.#queue.shift();
      if (next) next(this.#releaser());
      else this.#available += 1;
    });
  }
}
