import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { WorktreeManager, type WorktreeOptions } from "../../src/worktree/manager.ts";

const execute = promisify(execFile);

export async function git(directory: string, ...args: string[]): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const result = await execute("git", ["-c", "user.name=Worktree Fixture", "-c", "user.email=worktree@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", "-C", directory, ...args], {
    encoding: "utf8", env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_TERMINAL_PROMPT: "0" },
  });
  return result.stdout;
}

export async function fixture(options: Pick<WorktreeOptions, "projectPorts"> = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "mermaide-worktrees-")));
  const workspace = path.join(root, "repository"), dataDir = path.join(root, "data");
  await mkdir(workspace); await mkdir(dataDir);
  // Keep the fixture independent of the installed Git template and its sample hooks.
  await git(workspace, "init", "--initial-branch=main", "--template=");
  await writeFile(path.join(workspace, "hello.txt"), "original\n");
  await git(workspace, "add", "hello.txt"); await git(workspace, "commit", "-m", "Initial fixture");
  const input = { workspace, dataDir, readAllowed: () => true, ...options };
  const manager = await WorktreeManager.open(input);
  return { root, workspace, dataDir, input, manager, async dispose() { await manager.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } };
}
