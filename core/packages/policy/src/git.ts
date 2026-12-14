// What the push floor needs to know about a repository: its default branches and the branch
// checked out. Everything is read from the local repository (the remote-tracking `HEAD` refs that
// `git clone` and `git remote set-head` write), so a decision never makes a network call.
import { execFileSync } from "node:child_process";

export interface GitInfo {
  /** The default branches of the repository at `cwd` (for example `main`), never empty. */
  defaultBranches(cwd: string): readonly string[];
  /** The branch checked out at `cwd`, or null when HEAD is detached or it isn't a repository. */
  currentBranch(cwd: string): string | null;
}

/** When no remote says which branch is its default, these are. */
export const FALLBACK_DEFAULT_BRANCHES = ["main", "master"] as const;

const CACHE_MS = 30_000;

/** git's environment without variables that point it somewhere else, and no prompts or optional locks. */
function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) if (!key.startsWith("GIT_")) clean[key] = value;
  return { ...clean, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
}

/** A `GitInfo` that runs the local git binary (with a short timeout), caching default branches for 30 seconds. */
export function localGitInfo(options: { readonly git?: string; readonly env?: NodeJS.ProcessEnv; readonly clock?: () => number } = {}): GitInfo {
  const git = options.git ?? "git";
  const env = gitEnv(options.env ?? process.env);
  const clock = options.clock ?? Date.now;
  const cache = new Map<string, { at: number; branches: readonly string[] }>();
  const run = (cwd: string, args: readonly string[]): string | null => {
    try {
      return execFileSync(git, ["-C", cwd, ...args], { env, encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
  };
  return {
    defaultBranches(cwd) {
      const cached = cache.get(cwd);
      if (cached && clock() - cached.at < CACHE_MS) return cached.branches;
      const found = new Set<string>();
      for (const remote of (run(cwd, ["remote"]) ?? "").split("\n").filter(Boolean)) {
        const head = run(cwd, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]);
        if (head?.startsWith(`${remote}/`)) found.add(head.slice(remote.length + 1));
      }
      const configured = run(cwd, ["config", "--get", "init.defaultBranch"]);
      if (configured) found.add(configured);
      // Unknown means both usual names, so a push to either is refused rather than let through.
      const branches = found.size > 0 ? [...found] : [...FALLBACK_DEFAULT_BRANCHES];
      if (cache.size > 64) cache.clear();
      cache.set(cwd, { at: clock(), branches });
      return branches;
    },
    currentBranch(cwd) {
      return run(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]) || null;
    },
  };
}
