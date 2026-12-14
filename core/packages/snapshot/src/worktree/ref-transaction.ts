import { spawn, execFile } from "node:child_process";
import { WorktreeError } from "./types.ts";
import { gitInvocation } from "./process.ts";
import { smallFile } from "./files.ts";
import path from "node:path";

export interface HeadUpdate {
  readonly expectedBranch: string;
  readonly oldHead: string;
  readonly newHead: string;
}
type RefContext = { readonly workspace: string; readonly gitDir: string; readonly originalObjects: string };

/** Git owns HEAD and its referent locks from prepare until commit/abort. */
export async function preparedHeadUpdate(input: HeadUpdate & RefContext, operation: () => Promise<void>, rollback?: () => Promise<void>): Promise<void> {
  if (typeof input.newHead !== "string") throw new WorktreeError("invalid_input", "The reviewed Git commit identity is invalid.");
  await preparedRefChange(input, operation, rollback);
}

/** Lock the named ref without dereferencing, then prove its kind before deleting it. */
export async function preparedBranchDelete(input: Omit<HeadUpdate, "newHead"> & RefContext): Promise<void> {
  if (!input.expectedBranch || /[\s\0]/u.test(input.expectedBranch)) throw new WorktreeError("invalid_input", "The branch identity is invalid.");
  await preparedRefChange({ ...input, newHead: null }, async () => {});
}

async function preparedRefChange(input: Omit<HeadUpdate, "newHead"> & RefContext & { readonly newHead: string | null }, operation: () => Promise<void>, rollback?: () => Promise<void>): Promise<void> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.oldHead) || (input.newHead !== null && (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.newHead) || input.oldHead.length !== input.newHead.length))) throw new WorktreeError("invalid_input", "The reviewed Git commit identity is invalid.");
  const deleting = input.newHead === null;
  const invocation = gitInvocation(input.workspace, input.gitDir, input.originalObjects, ["update-ref", ...(deleting ? ["--no-deref"] : []), "--stdin", "-m", "Mermaide reviewed task merge"]);
  const child = spawn("git", invocation.args, { env: invocation.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let ended = false, buffered = "", prepared = false, committed = false, startedOperation = false;
  let waiting: { expected: string; resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  const failure = () => new WorktreeError("unavailable", "The Git reference transaction failed; existing worktree resources were retained.");
  const rejectWaiting = (error: Error) => { const pending = waiting; waiting = null; if (pending) { clearTimeout(pending.timer); pending.reject(error); } };
  const completion = new Promise<number>(resolve => {
    child.once("error", () => { ended = true; rejectWaiting(failure()); resolve(-1); });
    child.once("close", code => { ended = true; rejectWaiting(failure()); resolve(code ?? -1); });
  });
  child.stderr.resume();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffered += chunk;
    if (buffered.length > 4096) { rejectWaiting(failure()); child.kill(); return; }
    let end: number;
    while ((end = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, end).replace(/\r$/, ""); buffered = buffered.slice(end + 1);
      const pending = waiting;
      if (!pending || line !== pending.expected) { rejectWaiting(failure()); child.kill(); return; }
      waiting = null; clearTimeout(pending.timer); pending.resolve();
    }
  });
  child.stdin.on("error", () => rejectWaiting(failure()));
  const command = (text: string, expected: string): Promise<void> => new Promise((resolve, reject) => {
    if (ended || waiting) { reject(failure()); return; }
    const timer = setTimeout(() => { rejectWaiting(failure()); child.kill(); }, 30_000);
    waiting = { expected, resolve, reject, timer };
    child.stdin.write(text + "\n", error => { if (error) rejectWaiting(failure()); });
  });
  try {
    await command("start", "start: ok");
    const change = deleting ? `delete refs/heads/${input.expectedBranch} ${input.oldHead}` : `update HEAD ${input.newHead} ${input.oldHead}`;
    await command(`${change}\nprepare`, "prepare: ok"); prepared = true;
    if (!deleting && (await smallFile(path.join(input.gitDir, "HEAD"), 4096)).trim() !== `ref: refs/heads/${input.expectedBranch}`) throw new WorktreeError("conflict", "The destination branch changed since review.");
    // The prepared transaction holds HEAD and the ref chain. Refuse a second symbolic hop
    // before any checkout/index action can advance an unrelated branch at the same SHA.
    const direct = gitInvocation(input.workspace, input.gitDir, input.originalObjects, ["symbolic-ref", "--quiet", "--no-recurse", `refs/heads/${input.expectedBranch}`]);
    await new Promise<void>((resolve, reject) => {
      execFile("git", direct.args, { env: direct.env, timeout: 30_000, maxBuffer: 4096, windowsHide: true }, error => {
        if (error && "code" in error && error.code === 1) resolve();
        else reject(new WorktreeError("conflict", "The prepared branch must be direct; symbolic branch references cannot be changed."));
      });
    });
    startedOperation = true; await operation();
    await command("commit", "commit: ok"); committed = true; child.stdin.end();
    if (await completion !== 0) throw failure();
  } catch (error: unknown) {
    let recoveryFailed = false;
    if (!committed && startedOperation && rollback) { try { await rollback(); } catch { recoveryFailed = true; } }
    if (!committed && prepared && !ended) await command("abort", "abort: ok").catch(() => { child.kill(); });
    child.stdin.end();
    if (!ended) child.kill();
    await completion;
    if (recoveryFailed) throw new WorktreeError("unavailable", "The Git operation needs recovery. The task, review objects, and current destination files were retained; no cleanup was attempted.");
    throw error instanceof WorktreeError ? error : failure();
  } finally { if (!ended) { child.stdin.end(); child.kill(); } }
}
