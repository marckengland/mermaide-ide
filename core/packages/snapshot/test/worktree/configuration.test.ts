import { readFile, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { WorktreeGit } from "../../src/worktree/git.ts";
import { fixture, git } from "./fixture.ts";

const closes: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });

it("rejects a main worktree-specific merge helper before any worktree operation", async () => {
  const h = await fixture(); closes.push(() => h.dispose());
  await git(h.workspace, "config", "extensions.worktreeConfig", "true");
  await writeFile(path.join(h.workspace, ".git/config.worktree"), '[merge "hostile"]\n driver = never-run-this-helper %A\n');
  const access = new WorktreeGit(h.workspace, () => true);
  await expect(access.admit()).rejects.toThrow(/configuration|helper|unsupported/i);
});

it("rejects a managed worktree-specific helper after a clean validation", async () => {
  const h = await fixture(); closes.push(() => h.dispose());
  await git(h.workspace, "config", "extensions.worktreeConfig", "true");
  const task = await h.manager.prepare({ spec: "config", task: "1" });
  const access = new WorktreeGit(h.workspace, () => true); await access.admit(); await access.owned(task);
  const metadata = (await git(task.root!, "rev-parse", "--git-dir")).trim();
  await writeFile(path.join(metadata, "config.worktree"), '[merge "hostile"]\n driver = never-run-this-helper %A\n');
  await expect(access.owned(task)).rejects.toThrow(/configuration|helper|unsupported/i);
});

it("checks fresh bytes and current read policy even when configuration was validated before", async () => {
  const h = await fixture(); closes.push(() => h.dispose()); let allowed = true;
  const access = new WorktreeGit(h.workspace, () => allowed); await access.admit();
  const file = path.join(h.workspace, ".git/config"), before = await readFile(file, "utf8"), metadata = await stat(file);
  await writeFile(file, before + '\n[merge "hostile"]\n driver = never-run-this-helper %A\n');
  await utimes(file, metadata.atime, metadata.mtime);
  await expect(access.admit()).rejects.toThrow(/configuration|helper|unsupported/i);
  await writeFile(file, before); await access.admit(); allowed = false;
  await expect(access.admit()).rejects.toThrow(/excluded|admitted|metadata/i);
});
