// A policy engine over real temp folders: a workspace, a user config folder, and a home folder.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { initShellParser, PolicyEngine, type GitInfo } from "../src/index.ts";

/** A repository whose default branch is `main` and whose checked-out branch the test picks. */
export class FixedGit implements GitInfo {
  current: string | null;
  readonly defaults: readonly string[];
  constructor(input: { readonly current?: string | null; readonly defaults?: readonly string[] } = {}) {
    this.current = input.current === undefined ? "feature" : input.current;
    this.defaults = input.defaults ?? ["main"];
  }
  defaultBranches(): readonly string[] {
    return this.defaults;
  }
  currentBranch(): string | null {
    return this.current;
  }
}

export interface Fixture {
  readonly engine: PolicyEngine;
  readonly workspace: string;
  readonly userDir: string;
  readonly home: string;
  readonly worktrees: string;
  readonly git: FixedGit;
}

export async function fixture(input: { readonly workspace?: unknown; readonly user?: unknown; readonly git?: FixedGit } = {}): Promise<Fixture> {
  await initShellParser();
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "mermaide-policy-")));
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  const userDir = path.join(home, ".mermaide");
  const worktrees = path.join(home, ".mermaide", "data", "worktrees", "abc");
  mkdirSync(path.join(workspace, ".mermaide"), { recursive: true });
  mkdirSync(worktrees, { recursive: true });
  if (input.workspace !== undefined) writeFileSync(path.join(workspace, ".mermaide", "permissions.yaml"), typeof input.workspace === "string" ? input.workspace : stringify(input.workspace));
  if (input.user !== undefined) writeFileSync(path.join(userDir, "permissions.yaml"), typeof input.user === "string" ? input.user : stringify(input.user));
  const git = input.git ?? new FixedGit();
  // The OS temp folder holds the fixture itself, so tests say which folder is "temp".
  const engine = PolicyEngine.createSync({ workspace, userConfigDir: userDir, home, git, worktreeRoots: [worktrees], tempDirs: [path.join(root, "scratch")] });
  return { engine, workspace, userDir, home, worktrees, git };
}

export const shell = (engine: PolicyEngine, command: string, cwd?: string) => engine.evaluate({ kind: "shell", target: command, ...(cwd ? { cwd } : {}) });
