// Hard floors (R10.6, R39.5, design: "Hard floors"): compiled in, checked before any rule, and
// no mode, rule, or reviewer can override them.
//
// - Writing or deleting outside the workspace and its Mermaide worktrees. The OS temp folder and
//   the terminal devices (/dev/null, /dev/stdout, …) aren't "outside": the sandbox allows them too.
// - Changing Mermaide's own permissions.yaml or lock.json.
// - Reading keychains and credential stores (`security`, `secret-tool`, `cmdkey`,
//   ~/.aws/credentials, ~/.ssh/id_*, …).
// - `sudo` and `doas`.
// - `git push --force` (and `--force-with-lease`, `+refspec`, `--mirror`, `--all`), pushing to
//   the default branch, and `git reset --hard` / `git clean -f` outside a Mermaide worktree.
//
// Shell commands are checked through what the policy can see in the command line: redirect
// targets and the path arguments of commands that write files. The sandbox (task 3.8) enforces
// the write boundary for everything else a command does.
import os from "node:os";
import path from "node:path";
import { findGitSubcommand } from "./command-safety.ts";
import type { GitInfo } from "./git.ts";
import { canonicalPath, isSubpath, pathBelow } from "./paths.ts";
import type { Redirect, ShellCommand } from "./shell.ts";
import { commandWord } from "./unwrap.ts";
import { match as wildcard } from "./wildcard.ts";

export interface FloorContext {
  /** The workspace root (canonical: `canonicalPath`). */
  readonly workspace: string;
  /** Folders holding this workspace's Mermaide worktrees (canonical). */
  readonly worktreeRoots: readonly string[];
  readonly home: string;
  /** Folders anything may write (the OS temp folder; canonical). */
  readonly tempDirs: readonly string[];
  /** Mermaide's own permission and lock files, which tool calls may never change (canonical). */
  readonly protectedFiles: readonly string[];
  readonly git: GitInfo;
}

export type Finding = { readonly decision: "deny" | "ask"; readonly reason: string };

/** A path as the shell or a tool would resolve it, or why it can't be resolved statically. */
export type ResolvedPath = { readonly ok: true; readonly absolute: string; readonly real: string } | { readonly ok: false; readonly reason: string };

export function resolveTarget(target: string, cwd: string, home: string): ResolvedPath {
  if (target.includes("$") || target.includes("`")) return { ok: false, reason: `the path ${target} depends on a variable` };
  let absolute: string;
  if (target === "~" || target.startsWith("~/")) absolute = path.join(home, target.slice(1));
  else if (target.startsWith("~")) return { ok: false, reason: `the path ${target} names another user's home folder` };
  else absolute = path.resolve(cwd, target);
  return { ok: true, absolute, real: canonicalPath(absolute) };
}

const DEVICES = ["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty", "/dev/fd/*", "/dev/zero"];

/** Whether a canonical path is in one of the (canonical) roots. */
const within = (roots: readonly string[], candidate: string): boolean => roots.some((root) => isSubpath(root, candidate));
/** Whether a path as written is below one of the roots, however it spells them (`/var` for `/private/var`, an 8.3 short name). */
const writtenWithin = (roots: readonly string[], absolute: string): boolean => roots.some((root) => pathBelow(root, absolute) !== undefined);

/** Whether the workspace or one of its worktrees holds this path (both as written and through symlinks). */
export function inWorkspace(resolved: { readonly absolute: string; readonly real: string }, context: FloorContext): boolean {
  const roots = [context.workspace, ...context.worktreeRoots];
  return writtenWithin(roots, resolved.absolute) && within(roots, resolved.real);
}

/** Windows device paths bypass normal file ancestry. The application credential
 * broker must never be an admitted file-tool or literal shell target. */
function privatePipeTarget(target: string): boolean {
  const value = target.replaceAll("\\", "/").toLowerCase();
  return /(?:^|[="' ])(?:\/\/[^/]+\/pipe\/|\/\/[^/]+\/globalroot\/device\/namedpipe\/|\/device\/namedpipe\/)mermaide-attach-[a-f0-9]{32}(?:$|["' /])/i.test(value);
}
const pipeDenied = (): Finding => ({ decision: "deny", reason: "Tool calls can't access the private Core attachment pipe." });

/** The write floor for one path, or null when it may be written (rules still decide). */
export function writeFloor(target: string, cwd: string, context: FloorContext): Finding | null {
  if (privatePipeTarget(target)) return pipeDenied();
  const resolved = resolveTarget(target, cwd, context.home);
  if (!resolved.ok) return { decision: "ask", reason: `Can't tell where this writes: ${resolved.reason}.` };
  const protectedHit = context.protectedFiles.some((file) => isSubpath(file, resolved.absolute) || isSubpath(file, resolved.real));
  if (protectedHit) return { decision: "deny", reason: `Tool calls can't change Mermaide's own permission rules or lock file (${resolved.absolute}).` };
  if (inWorkspace(resolved, context)) return null;
  if (DEVICES.some((device) => wildcard(resolved.absolute, device))) return null;
  if (within(context.tempDirs, resolved.real) && writtenWithin(context.tempDirs, resolved.absolute)) return null;
  return { decision: "deny", reason: `Writing outside the workspace and its worktrees isn't allowed (${resolved.absolute}).` };
}

/** Credential stores, relative to the home folder (`*` within a name, `/**` for a whole folder). The sandbox denies reading them too. */
export const CREDENTIAL_STORES: readonly string[] = [".aws/credentials", ".ssh/id_*", ".gnupg/private-keys-v1.d/**", ".gnupg/secring.gpg", "Library/Keychains/**", ".local/share/keyrings/**", ".docker/config.json", ".git-credentials", ".config/gh/hosts.yml", ".password-store/**"];
const credentialPaths = CREDENTIAL_STORES.flatMap(store => store.endsWith("/**") ? [store, store.slice(0, -3)] : [store]);
const credentialSuffixes = credentialPaths.map(store => `**/${store}`);

function isCredentialStore(resolved: { readonly absolute: string; readonly real: string }, home: string): boolean {
  for (const candidate of new Set([resolved.absolute, resolved.real])) {
    // pathBelow returns a suffix of the candidate, even when an ancestor aliases home.
    // Only a possible match needs the filesystem walk to establish that ancestry.
    if (!credentialSuffixes.some(pattern => wildcard(candidate, pattern))) continue;
    const rel = pathBelow(home, candidate);
    if (rel === undefined) continue;
    if (rel.endsWith(".pub")) continue;
    if (credentialPaths.some(pattern => wildcard(rel, pattern))) return true;
  }
  return false;
}

/** The read floor for one path. */
export function readFloor(target: string, cwd: string, context: FloorContext): Finding | null {
  if (privatePipeTarget(target)) return pipeDenied();
  const resolved = resolveTarget(target, cwd, context.home);
  if (!resolved.ok) return null;
  return isCredentialStore(resolved, context.home) ? { decision: "deny", reason: `Reading credential stores isn't allowed (${resolved.absolute}).` } : null;
}

const positional = (args: readonly string[]): string[] => {
  const out: string[] = [];
  let rest = false;
  for (const arg of args) {
    if (!rest && arg === "--") {
      rest = true;
      continue;
    }
    if (!rest && arg.startsWith("-") && arg !== "-") continue;
    out.push(arg);
  }
  return out;
};

/** Files a command writes or deletes, as far as its argv shows. */
export function writeTargets(argv: readonly string[]): string[] {
  const word = argv[0] === undefined ? "" : commandWord(argv[0]);
  const args = argv.slice(1);
  const operands = positional(args);
  const targetDir = (() => {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? "";
      if (arg === "-t" || arg === "--target-directory") return args[i + 1];
      if (arg.startsWith("--target-directory=")) return arg.slice("--target-directory=".length);
    }
    return undefined;
  })();
  switch (word) {
    case "rm":
    case "rmdir":
    case "unlink":
    case "shred":
    case "touch":
    case "mkdir":
    case "tee":
    case "truncate":
      return operands;
    case "chmod":
    case "chown":
    case "chgrp":
      return operands.slice(1);
    case "mv":
      return targetDir ? [...operands, targetDir] : operands;
    case "cp":
    case "ln":
    case "install":
    case "rsync":
      if (targetDir) return [targetDir];
      return operands.length > 1 ? operands.slice(-1) : [];
    case "dd":
      return args.filter((arg) => arg.startsWith("of=")).map((arg) => arg.slice(3));
    case "sed":
    case "perl":
      return args.some((arg) => /^-[a-zA-Z]*i/.test(arg) || arg.startsWith("--in-place")) ? operands.slice(args.some((arg) => arg === "-e" || arg === "--expression") ? 0 : 1) : [];
    default:
      return [];
  }
}

/** Where `cd`, `pushd`, and `git -C` point, so later relative paths resolve from there. */
export function cdTarget(argv: readonly string[]): string | undefined {
  const word = argv[0] === undefined ? "" : commandWord(argv[0]);
  if (word !== "cd" && word !== "pushd") return undefined;
  return positional(argv.slice(1))[0] ?? "~";
}

/** The push floor: force, mirror or all branches, and the default branch. */
export function pushFloor(argv: readonly string[], cwd: string, context: FloorContext): Finding | null {
  if (argv[0] === undefined || commandWord(argv[0]) !== "git") return null;
  const { idx, subcommand } = findGitSubcommand(argv, null);
  if (subcommand !== "push") return null;
  let gitCwd = cwd;
  for (let i = 1; i < idx; i++) {
    const arg = argv[i] ?? "";
    if (arg === "-C" && argv[i + 1] !== undefined) gitCwd = path.resolve(gitCwd, argv[i + 1] ?? "");
    else if (arg.startsWith("-C") && arg.length > 2) gitCwd = path.resolve(gitCwd, arg.slice(2));
  }
  const args = argv.slice(idx + 1);
  const valueFlags = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);
  const operands: string[] = [];
  let tagsOnly = false;
  let deleting = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--force" || arg === "-f" || arg.startsWith("--force-with-lease") || arg === "--force-if-includes" || (/^-[a-zA-Z]+$/.test(arg) && arg.includes("f"))) {
      return { decision: "deny", reason: "Force-pushing isn't allowed." };
    }
    if (arg === "--mirror" || arg === "--all" || arg === "--branches") return { decision: "deny", reason: "Pushing every branch includes the default branch, which isn't allowed." };
    if (arg === "--tags") tagsOnly = true;
    if (arg === "--delete" || arg === "-d") deleting = true;
    if (valueFlags.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    operands.push(arg);
  }
  const refspecs = operands.slice(1);
  const defaults = new Set(context.git.defaultBranches(gitCwd));
  const current = (): string | null => context.git.currentBranch(gitCwd);
  const branchOf = (ref: string): string | null => {
    const name = ref === "HEAD" || ref === "@" ? current() : ref;
    return name === null ? null : name.replace(/^refs\/heads\//, "");
  };
  const refused = (branch: string): Finding => ({ decision: "deny", reason: `Pushing to the default branch (${branch}) isn't allowed. Push another branch and open a pull request.` });
  if (refspecs.length === 0) {
    if (tagsOnly) return null;
    const branch = current();
    if (branch === null) return { decision: "ask", reason: "Can't tell which branch this push goes to." };
    return defaults.has(branch) ? refused(branch) : null;
  }
  for (const spec of refspecs) {
    if (spec.startsWith("+")) return { decision: "deny", reason: "Force-pushing isn't allowed." };
    if (spec === ":") return { decision: "deny", reason: "Pushing every matching branch includes the default branch, which isn't allowed." };
    const colon = spec.indexOf(":");
    const destination = colon >= 0 ? spec.slice(colon + 1) : spec;
    const branch = branchOf(destination === "" ? spec.slice(0, colon) : destination);
    if (branch === null) return { decision: "ask", reason: "Can't tell which branch this push goes to." };
    if (defaults.has(branch) && (!tagsOnly || colon >= 0 || deleting || !branch.startsWith("refs/tags/"))) return refused(branch);
  }
  return null;
}

/** `git reset --hard` and `git clean -f` throw work away; only a Mermaide worktree may. */
function discardFloor(argv: readonly string[], cwd: string, context: FloorContext): Finding | null {
  if (argv[0] === undefined || commandWord(argv[0]) !== "git") return null;
  const { idx, subcommand } = findGitSubcommand(argv, null);
  const args = argv.slice(idx + 1);
  const hard = subcommand === "reset" && args.includes("--hard");
  const clean = subcommand === "clean" && args.some((arg) => arg === "--force" || /^-[a-zA-Z]*f/.test(arg));
  if (!hard && !clean) return null;
  if (within(context.worktreeRoots, canonicalPath(cwd))) return null;
  return { decision: "deny", reason: `git ${hard ? "reset --hard" : "clean -f"} discards work, so it only runs in a Mermaide worktree.` };
}

const ELEVATE = new Set(["sudo", "doas", "su", "pkexec", "runas"]);
const KEYCHAIN_TOOLS = new Set(["security", "secret-tool", "cmdkey", "keyctl"]);

/** The floors for one simple command run from `cwd`. */
export function commandFloors(command: ShellCommand, cwd: string, context: FloorContext): Finding[] {
  const findings: Finding[] = [];
  // `sudo …`, and `sudo` behind other wrappers (`timeout 5 sudo …`).
  const commandWords = [...command.wrappers, command.effective[0] ?? ""].map(commandWord);
  if (commandWords.some((word) => ELEVATE.has(word))) findings.push({ decision: "deny", reason: "sudo and doas aren't allowed." });
  const tool = command.effective[0] === undefined ? "" : commandWord(command.effective[0]);
  if (KEYCHAIN_TOOLS.has(tool)) findings.push({ decision: "deny", reason: `Reading the keychain or credential stores (${tool}) isn't allowed.` });
  for (const arg of [...command.argv.slice(1), ...command.effective.slice(1)]) {
    if (privatePipeTarget(arg)) { findings.push(pipeDenied()); continue; }
    if (!arg.includes("/") && !arg.startsWith("~")) continue;
    const value = arg.includes("=") && !arg.startsWith("/") && !arg.startsWith("~") ? arg.slice(arg.indexOf("=") + 1) : arg;
    const floor = readFloor(value, cwd, context);
    if (floor) findings.push(floor);
  }
  for (const target of writeTargets(command.effective)) {
    const floor = writeFloor(target, cwd, context);
    if (floor) findings.push(floor);
  }
  const push = pushFloor(command.effective, cwd, context);
  if (push) findings.push(push);
  const discard = discardFloor(command.effective, cwd, context);
  if (discard) findings.push(discard);
  return findings;
}

export function redirectFloor(redirect: Redirect, cwd: string, context: FloorContext): Finding | null {
  if (redirect.reads) return readFloor(redirect.target, cwd, context);
  return writeFloor(redirect.target, cwd, context);
}

/** The context for a workspace, with the defaults the Core uses. */
export function floorContext(input: { readonly workspace: string; readonly worktreeRoots?: readonly string[]; readonly home?: string; readonly userConfigDir?: string; readonly git: GitInfo; readonly tempDirs?: readonly string[] }): FloorContext {
  const home = input.home ?? os.homedir();
  const userConfigDir = input.userConfigDir ?? path.join(home, ".mermaide");
  // Every root canonical, like every path checked against them.
  const workspace = canonicalPath(input.workspace);
  const temp = input.tempDirs ?? (process.platform === "win32" ? [os.tmpdir()] : [os.tmpdir(), "/tmp"]);
  const tempDirs = [...new Set(temp.map((dir) => canonicalPath(dir)))];
  return {
    workspace,
    worktreeRoots: [...new Set((input.worktreeRoots ?? []).map((root) => canonicalPath(root)))],
    home,
    tempDirs,
    protectedFiles: [path.join(workspace, ".mermaide", "permissions.yaml"), path.join(workspace, ".mermaide", "lock.json"), path.join(userConfigDir, "permissions.yaml"), path.join(userConfigDir, "lock.json")].map((file) => canonicalPath(file)),
    git: input.git,
  };
}
