import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { WorkerActivity } from "@mermaide/engine";
import { BoardCard, BoardQueueRequest, BoardSnapshot, type BoardCandidate, type WorktreeInventory, type WorktreeTask, type ToolCallStatus } from "@mermaide/protocol";
import { z } from "zod";
import { boardText, saveBoard } from "./board-store.ts";

const Job = z.object({
  id: z.string().regex(/^bd_[a-f0-9]{32}$/), spec: z.string().min(1).max(100), root: z.enum([".kiro/specs", ".mermaide/specs"]), task: z.string().min(1).max(100),
  group: z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/), inputHash: z.string().regex(/^[a-f0-9]{64}$/), executionKey: z.uuid(), worktreeId: z.string().nullable(),
  stage: z.enum(["queued", "ready", "starting", "running", "stopping", "cancelling", "review", "failed", "cancelled"]), createdAt: z.iso.datetime(), startedAt: z.iso.datetime().nullable(), endedAt: z.iso.datetime().nullable(),
  model: z.string().max(200).nullable(), reason: z.string().max(1000).nullable(), cost: z.object({ usd: z.number().nonnegative().nullable(), complete: z.boolean() }).strict(),
}).strict();
export type BoardJob = z.infer<typeof Job>;
const State = z.object({ version: z.literal(1), workspace: z.string(), jobs: z.array(Job).max(1000) }).strict();
export interface BoardSource {
  candidates(): Promise<z.infer<typeof BoardCandidate>[]>;
  capture(target: Pick<BoardJob, "spec" | "root" | "task">): Promise<string>;
}
export interface BoardObservation {
  readonly ready: boolean;
  readonly reason: string | null;
  readonly active: { readonly operationKey: string | null; readonly turn: string | null; readonly updated: string; readonly waiting: "permission" | "question" | "budget" | "verification" | null; readonly tools?: readonly { id: string; name: string }[]; readonly model?: string | null } | null;
  readonly receipt: { readonly operationKey: string; readonly passed: boolean; readonly model: string | null; readonly durationMs: number } | null;
  readonly cost: BoardCard["cost"];
}
export interface BoardWorker {
  inspect(job: BoardJob): Promise<BoardObservation>;
  start(job: BoardJob): Promise<void>;
  stop(operationKey: string): Promise<void>;
  close(): Promise<void>;
}
interface Options {
  readonly workspace: string; readonly file: string; readonly source: BoardSource;
  readonly worktrees: { inventory(): Promise<WorktreeInventory>; prepare(input: { spec: string; task: string }): Promise<WorktreeTask>; complete(id: string): Promise<WorktreeTask>; remove?(id: string, input: {}): Promise<{ removed: boolean }> };
  readonly connect: (worktree: WorktreeTask, progress: (event: { turn: string; tool?: { id: string; name: string; status: ToolCallStatus } }) => void) => Promise<BoardWorker>;
  readonly allowed: () => boolean;
  readonly emit: (event: { type: "mermaide.board"; data: { epoch: string; revision: number } } | { type: "mermaide.board.stalled"; data: { epoch: string; id: string; episode: number } }) => void;
  readonly redact?: (value: string) => string;
  readonly now?: () => number;
  readonly stallTimeout?: number;
  readonly contributions?: () => Promise<BoardCard[]>;
}

/** One coordinator per owned workspace Core. No provider, shell, or Git execution here. */
export class TaskBoard {
  readonly #options: Options;
  readonly #epoch = randomUUID();
  readonly #workers = new Map<string, BoardWorker>();
  readonly #activity = new Map<string, WorkerActivity>();
  readonly #observed = new Map<string, string>();
  #state: z.infer<typeof State>;
  #revision = 0;
  #tail: Promise<unknown> = Promise.resolve();
  #closed = false;
  #pending = 0;
  #timer: ReturnType<typeof setInterval> | undefined;
  #lastProjection = "";
  get busy(): boolean { return this.#pending > 0; }

  private constructor(options: Options, state: z.infer<typeof State>) { this.#options = options; this.#state = state; }
  static async open(input: Options): Promise<TaskBoard> {
    const options = { ...input, workspace: await realpath(input.workspace), file: path.join(await realpath(path.dirname(input.file)), path.basename(input.file)) };
    const text = await boardText(options.file), state = text === null ? { version: 1 as const, workspace: options.workspace, jobs: [] } : State.parse(JSON.parse(text));
    if (state.workspace !== options.workspace || new Set(state.jobs.map(job => job.id)).size !== state.jobs.length) throw new Error("Task board metadata belongs to a different workspace or contains duplicate IDs.");
    return new TaskBoard(options, state);
  }
  start(): void { this.#timer ??= setInterval(() => { if (!this.busy) void this.tick().catch(() => {}); }, 2000); this.#timer.unref(); }
  invalidate(): void { if (!this.#closed) this.#change(); }
  async close(): Promise<void> { this.#closed = true; clearInterval(this.#timer); await this.#tail; for (const worker of this.#workers.values()) await worker.close(); this.#workers.clear(); }
  #serial<T>(run: () => Promise<T>): Promise<T> {
    this.#pending++;
    const work = this.#tail.then(() => { if (this.#closed) throw new Error("Task board is closed."); return run(); });
    this.#tail = work.catch(() => {}).finally(() => { this.#pending--; }); return work;
  }
  async #save(): Promise<void> { await saveBoard(this.#options.file, this.#state); }
  #now(): number { return this.#options.now?.() ?? Date.now(); }
  #change(): void { this.#revision++; this.#options.emit({ type: "mermaide.board", data: { epoch: this.#epoch, revision: this.#revision } }); }
  #watch(job: BoardJob): WorkerActivity {
    let activity = this.#activity.get(job.id);
    if (!activity) { activity = new WorkerActivity({ now: () => this.#now(), ...(this.#options.stallTimeout ? { timeout: this.#options.stallTimeout } : {}) }); this.#activity.set(job.id, activity); }
    return activity;
  }
  async queue(input: BoardQueueRequest): Promise<BoardSnapshot> {
    return this.#serial(async () => {
      const request = BoardQueueRequest.parse(input);
      if (!this.#options.allowed()) throw new Error("Task dispatch is paused for workspace review or maintenance.");
      if (this.#state.jobs.length + request.tasks.length > 1000) throw new Error("Task board queue limit reached.");
      const candidates = await this.#options.source.candidates(), spec = candidates.find(candidate => candidate.spec === request.spec && candidate.root === request.root);
      if (!spec || request.tasks.some(id => !spec.tasks.some(task => task.id === id))) throw new Error("Select approved, unfinished leaf tasks with merged prerequisites.");
      if (this.#state.jobs.some(job => job.spec === request.spec && job.root === request.root && request.tasks.includes(job.task))) throw Object.assign(new Error("A selected task is already on this board; inspect its existing worktree."), { code: "conflict" });
      const jobs: BoardJob[] = [];
      for (const task of request.tasks) {
        const target = { spec: request.spec, root: request.root, task };
        const id = "bd_" + randomUUID().replaceAll("-", ""), group = request.spec.slice(0, 40).replace(/[^a-z0-9_-]/g, "-") + "-" + createHash("sha256").update(request.root + "/" + request.spec).digest("hex").slice(0, 12) + "-" + id.slice(3);
        jobs.push({ ...target, id, group, inputHash: await this.#options.source.capture(target), executionKey: randomUUID(), worktreeId: null, stage: "queued", createdAt: new Date(this.#now()).toISOString(), startedAt: null, endedAt: null, model: request.model ?? null, reason: null, cost: { usd: null, complete: false } });
      }
      this.#state.jobs.push(...jobs); await this.#save(); this.#change(); return this.#snapshot();
    });
  }
  async stop(id: string, operationKey: string): Promise<BoardSnapshot> {
    return this.#serial(async () => {
      const job = this.#state.jobs.find(job => job.id === id);
      if (!job || job.executionKey !== operationKey || !["ready", "queued", "starting", "running"].includes(job.stage)) throw Object.assign(new Error("That task execution is no longer active."), { code: job ? "conflict" : "not_found" });
      if (job.stage === "starting" || job.stage === "running") {
        const worker = this.#workers.get(id); if (!worker) throw new Error("Open the worktree to reconnect before stopping this execution.");
        await worker.stop(operationKey);
        job.stage = "stopping"; job.reason = "Stop requested. Waiting for the task to release its execution safely.";
        await this.#save(); this.#change(); return this.#snapshot();
      }
      job.stage = "cancelling"; job.reason = "Cancellation pending. The worktree is retained until queue capacity is safely released.";
      await this.#save();
      await this.#cancel(job); this.#change(); return this.#snapshot();
    });
  }
  async #cancel(job: BoardJob): Promise<void> {
    const inventory = await this.#options.worktrees.inventory();
    const task = inventory.tasks.find(task => job.worktreeId ? task.id === job.worktreeId : task.spec === job.group && task.task === job.task);
    if (task) {
      if (task.spec !== job.group || task.task !== job.task) throw new Error("Cancellation worktree ownership changed.");
      job.worktreeId = task.id;
      if (task.status === "queued") {
        const removed = await this.#options.worktrees.remove?.(task.id, {});
        if (!removed?.removed) throw new Error("Cancellation must release the queued worktree claim.");
      } else if (task.status === "ready") await this.#options.worktrees.complete(task.id);
      else if (task.status === "creating" || task.status === "merging") throw new Error("Wait for the owned worktree operation before cancellation settles.");
    }
    job.stage = "cancelled"; job.reason = "Stopped by you. Inspect retained changes before starting other work."; job.endedAt = new Date(this.#now()).toISOString();
    await this.#save(); this.#watch(job).finish();
  }
  async snapshot(): Promise<BoardSnapshot> { return this.#serial(() => this.#snapshot()); }
  async tick(): Promise<void> {
    return this.#serial(async () => {
      if (!this.#options.allowed()) return;
      if (!this.#state.jobs.some(job => ["queued", "ready", "starting", "running", "stopping", "cancelling", "failed"].includes(job.stage))) return;
      let inventory = await this.#options.worktrees.inventory();
      for (const job of this.#state.jobs) {
        if (["review", "cancelled"].includes(job.stage)) continue;
        const activity = this.#watch(job);
        try {
          if (job.stage === "cancelling") { await this.#cancel(job); continue; }
          if (job.worktreeId === null) {
            if (job.stage === "failed") continue;
            // Recover prepare's lost response by its exact root-qualified branch identity.
            const existing = inventory.tasks.find(task => task.spec === job.group && task.task === job.task);
            const task = existing ?? await this.#options.worktrees.prepare({ spec: job.group, task: job.task });
            job.worktreeId = task.id; job.stage = "ready"; await this.#save();
            inventory = await this.#options.worktrees.inventory();
          }
          const task = inventory.tasks.find(task => task.id === job.worktreeId);
          if (!task || task.spec !== job.group || task.task !== job.task) throw new Error("The owned worktree is missing or changed; retained for manual inspection.");
          if (task.status === "queued" || task.status === "creating") { job.reason = null; continue; }
          if (!(task.status === "ready" || task.status === "in_review" && ["starting", "running", "stopping", "failed"].includes(job.stage)) || !task.root) throw new Error("The worktree requires review before execution.");
          let worker = this.#workers.get(job.id);
          if (!worker) {
            worker = await this.#options.connect(task, event => {
              if (this.#closed || !["starting", "running", "stopping"].includes(job.stage)) return;
              if (event.tool) activity.tool(event.turn, event.tool.id, event.tool.name, event.tool.status); else activity.progress(event.turn);
            }); this.#workers.set(job.id, worker);
          }
          const observation = await worker.inspect(job); job.cost = observation.cost;
          if (observation.active?.operationKey === job.executionKey) {
            if (job.stage === "failed") {
              job.startedAt = new Date(this.#now()).toISOString();
              job.endedAt = null;
            }
            job.model = observation.active.model ?? job.model;
            if (job.stage !== "stopping") { job.stage = "running"; job.reason = observation.reason; }
            const identity = observation.active.turn ?? job.executionKey;
            activity.begin(identity);
            activity.syncTools(identity, observation.active.tools ?? []);
            if (this.#observed.get(job.id) !== observation.active.updated) { this.#observed.set(job.id, observation.active.updated); activity.progress(identity); }
            if (observation.active.waiting) activity.waiting(identity, observation.active.waiting);
          } else if (observation.receipt?.operationKey === job.executionKey) {
            if (job.stage === "failed" && !observation.receipt.passed) continue;
            if (task.status === "ready") await this.#options.worktrees.complete(task.id);
            job.stage = observation.receipt.passed ? "review" : "failed"; job.model = observation.receipt.model; job.endedAt = new Date(this.#now()).toISOString();
            job.reason = observation.receipt.passed ? "Verification passed. Review the diff before merging." : "Execution did not pass verification. Inspect the retained worktree.";
            await this.#save(); activity.finish();
            if (job.stage === "review") { await worker.close(); this.#workers.delete(job.id); }
            continue;
          } else if (job.stage === "failed") {
            // Observe retries approved in the worker. The Board never dispatches a failed job again.
            continue;
          } else if (job.stage === "starting" || job.stage === "running" || job.stage === "stopping") {
            job.reason = "Execution was interrupted or its result is unknown. Inspect the worktree; it will not be replayed."; activity.disconnected();
          } else if (!observation.ready || observation.active) {
            job.reason = observation.reason ?? "Another task owns this worktree. Open it to review."; activity.disconnected();
          } else {
            if (await this.#options.source.capture(job) !== job.inputHash) throw new Error("Approved source inputs changed after queueing. Review this worktree before execution.");
            if (!this.#options.allowed()) return;
            job.stage = "starting"; job.startedAt = new Date(this.#now()).toISOString(); job.reason = null;
            await this.#save(); // An ambiguous request is never automatically sent twice.
            await worker.start(job); job.stage = "running"; activity.begin(job.executionKey);
          }
          if (activity.tick()) this.#options.emit({ type: "mermaide.board.stalled", data: { epoch: this.#epoch, id: job.id, episode: activity.snapshot().episode } });
        } catch {
          if (job.stage !== "failed") {
            job.reason = job.stage === "cancelling" ? "Cancellation pending. The worktree is retained until queue capacity is safely released." : ["starting", "running", "stopping"].includes(job.stage) ? "Worker disconnected or its execution is uncertain. Open the worktree; no action was replayed." : "Open this worktree and review its configuration, project commands and approved source inputs.";
            activity.disconnected();
          }
          const worker = this.#workers.get(job.id); if (worker) { await worker.close(); this.#workers.delete(job.id); }
        }
      }
      await this.#save();
      const projection = JSON.stringify([this.#state.jobs, [...this.#activity].map(([id, activity]) => [id, activity.snapshot()])]);
      if (projection !== this.#lastProjection) { this.#lastProjection = projection; this.#change(); }
    });
  }
  async #snapshot(): Promise<BoardSnapshot> {
    const inventory = await this.#options.worktrees.inventory(), records = new Map(inventory.tasks.map(task => [task.id, task]));
    const cards: BoardCard[] = this.#state.jobs.map(job => {
      const task = records.get(job.worktreeId ?? ""), activity = this.#watch(job).snapshot();
      const merged = task?.status === "merged", queued = ["queued", "ready"].includes(job.stage) && (task?.status === "queued" || task?.status === "creating" || job.worktreeId === null);
      const column = merged ? "done" : queued ? "queued" : job.stage === "review" ? "review" : job.stage === "running" && !job.reason && !["permission", "question", "budget", "disconnected"].includes(activity.kind) ? "working" : "waiting";
      return { id: job.id, source: { kind: "mermaide", name: "Mermaide" }, spec: job.spec, root: job.root, task: job.task, worktreeId: task?.id ?? null, branch: task?.branch ?? null, model: job.model, cost: job.cost, column, activity, elapsedMs: Math.max(0, (job.endedAt ? Date.parse(job.endedAt) : this.#now()) - Date.parse(job.startedAt ?? job.createdAt)), reason: job.reason, executionKey: job.executionKey, canOpen: !!task?.root, canStop: ["queued", "ready", "starting", "running"].includes(job.stage), canReview: !!task?.root, canMerge: job.stage === "review" && task?.status === "in_review" };
    });
    for (const task of inventory.tasks) if (!this.#state.jobs.some(job => job.worktreeId === task.id)) cards.push({ id: task.id, source: { kind: "mermaide", name: "Mermaide" }, spec: task.spec, root: null, task: task.task, worktreeId: task.id, branch: task.branch, model: null, cost: { usd: null, complete: false }, elapsedMs: Math.max(0, this.#now() - Date.parse(task.createdAt)), activity: { kind: "idle", operation: null, silentMs: 0, stalled: false, episode: 0 }, column: task.status === "merged" ? "done" : task.status === "in_review" ? "review" : task.status === "queued" || task.status === "creating" ? "queued" : "waiting", reason: task.status === "in_review" ? "Manually prepared worktree. Review its changes before merging." : task.error ?? "Open the worktree to continue.", executionKey: null, canOpen: !!task.root, canStop: false, canReview: !!task.root, canMerge: task.status === "in_review" });
    const supplied = await this.#options.contributions?.() ?? [];
    for (const card of supplied) if (!cards.some(existing => existing.id === card.id)) cards.push(BoardCard.parse({ ...card, canOpen: false, canStop: false, canReview: false, canMerge: false, executionKey: null, worktreeId: null }));
    const result = BoardSnapshot.parse({ epoch: this.#epoch, revision: this.#revision, cards, candidates: await this.#options.source.candidates(), problem: this.#options.allowed() ? null : "Dispatch paused for workspace review or maintenance." });
    const redact = this.#options.redact;
    if (redact) return BoardSnapshot.parse({ ...result, cards: result.cards.map(card => ({ ...card, source: { ...card.source, name: redact(card.source.name) }, branch: card.branch === null ? null : redact(card.branch), model: card.model === null ? null : redact(card.model), reason: card.reason === null ? null : redact(card.reason) })), candidates: result.candidates.map(spec => ({ ...spec, tasks: spec.tasks.map(task => ({ ...task, title: redact(task.title) })) })) });
    return result;
  }
}
