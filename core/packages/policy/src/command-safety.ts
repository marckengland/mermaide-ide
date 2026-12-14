// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0
// Ported from: google-gemini/gemini-cli@2fe7c2d3f065dc40ad573d50b2091116f8a4aa18 packages/core/src/sandbox/utils/commandSafety.ts
//
// Modified by the Mermaide contributors:
// - `isKnownSafeCommand` and `isDangerousCommand` take one simple command's argv, already split
//   and unwrapped by Mermaide's tree-sitter pass (shell.ts). So the `bash -lc "…"` branch, which
//   re-split scripts with shell-quote, is left out: Mermaide treats `bash -c` as an ask and checks
//   its script's commands one by one. `isStrictlyApproved` (the macOS approved-tools list) is left
//   out too; permission rules play that part.
// - The path helpers (`resolveToRealPath`, `isTrustedSystemPath`) come in through `SafetyOptions`,
//   which the tests set instead of mocking the module.
// - `cd` without a path escapes to the home folder, as in Gemini; the workspace and cwd are
//   required arguments.
// Taken as-is: the safe command table, the per-tool flag checks (base64, find, rg, git, sed, grep,
// cd), path arguments that must stay in the workspace (through symlinks, with `$`, backticks, and
// `~user` treated as escaping), and the dangerous checks (`rm -f`, `ln -s`, `find -exec`, rg's
// `--pre`, git config overrides, base64 output).
import { lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalPath, isInside, isSubpath, pathBelow } from "./paths.ts";

export interface SafetyOptions {
  /** Resolve symlinks. Defaults to the real file system. */
  readonly realpath?: (target: string) => string;
  /** Whether an absolute command path is a trusted system binary (/usr/bin, /opt/homebrew/bin, …). */
  readonly isTrustedSystemPath?: (target: string) => boolean;
}

const TRUSTED_PREFIXES = ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin", "/opt/homebrew/Cellar", "/usr/local/Cellar", "/usr/sbin", "/sbin"];

export function isTrustedSystemPath(target: string): boolean {
  const normalized = path.resolve(target);
  if (process.platform === "win32") {
    const prefixes = [process.env.SystemRoot || "C:\\Windows", process.env.ProgramFiles || "C:\\Program Files", process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)"].map((prefix) => path.resolve(prefix).toLowerCase());
    return prefixes.some((prefix) => normalized.toLowerCase() === prefix || normalized.toLowerCase().startsWith(`${prefix}\\`));
  }
  return TRUSTED_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
}

const realpathDefault = (target: string): string => realpathSync.native(target);

function isRipgrepCommand(cmd: string): boolean {
  const base = path.basename(cmd);
  return base === "rg" || base === "rg.exe";
}

function isTrustedCommandPath(cmd: string, options: SafetyOptions): boolean {
  if (!path.isAbsolute(cmd)) return false;
  try {
    const real = (options.realpath ?? realpathDefault)(cmd);
    return (options.isTrustedSystemPath ?? isTrustedSystemPath)(real);
  } catch {
    return false;
  }
}

/**
 * Whether an argument of a file-reading command points outside the workspace, or resolves through
 * a symlink to somewhere outside it.
 */
function isPathEscapingWorkspace(arg: string, workspaceRoot: string, cwd: string): boolean {
  if (!arg) return false;
  // Unresolved shell variables or backticks can't be checked statically.
  if (arg.includes("$") || arg.includes("`")) return true;
  let target: string;
  if (arg === "~" || arg.startsWith("~/") || arg.startsWith("~\\")) target = path.resolve(os.homedir(), arg.slice(2));
  else if (arg.startsWith("~")) return true;
  else target = path.resolve(cwd, arg);
  // In the workspace as written (however the root is spelled), and where it lands: the target or
  // any folder above it may be a symlink that leads out of the workspace.
  return pathBelow(workspaceRoot, target) === undefined || !isInside(workspaceRoot, target);
}

/** Whether `arg`, which starts with `-`, is actually an existing file (so it's a path, not a flag). */
function isExistingPath(arg: string, cwd: string): boolean {
  try {
    return lstatSync(path.resolve(cwd, arg), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

const SAFE_COMMANDS = new Set(["cat", "cd", "cut", "echo", "expr", "false", "grep", "head", "id", "ls", "nl", "paste", "pwd", "rev", "seq", "stat", "tail", "tr", "true", "uname", "uniq", "wc", "which", "whoami", "numfmt", "tac"]);
const FILE_READING_COMMANDS = new Set(["cat", "head", "tail", "tac", "nl", "stat", "wc", "cut", "paste", "rev", "uniq", "numfmt", "ls"]);
const FIND_UNSAFE = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fls", "-fprint", "-fprint0", "-fprintf"]);
const RG_UNSAFE_WITH_ARGS = ["--pre", "--hostname-bin"];
const RG_UNSAFE_WITHOUT_ARGS = new Set(["--search-zip", "-z"]);

/**
 * Whether one simple command is known to be safe to run without asking: read-only, and every path
 * it names stays in the workspace.
 */
export function isKnownSafeCommand(args: readonly string[], cwd: string, workspaceRoot: string, options: SafetyOptions = {}): boolean {
  if (args.length === 0) return false;
  return isSafeToCallWithExec(
    args.map((arg) => (arg === "zsh" ? "bash" : arg)),
    cwd,
    workspaceRoot,
    options,
  );
}

/** Checks path arguments of a reading command (`cat`, `grep`, `rg`, …), including `-f`/`--file` pattern files. */
function readArgsStayInside(args: readonly string[], workspace: string, cwd: string, withPatternFile: boolean): boolean {
  let passedDoubleDash = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (!passedDoubleDash) {
      if (arg === "--") {
        passedDoubleDash = true;
        continue;
      }
      if (arg === "-") continue;
      if (withPatternFile && (arg.startsWith("-f") || arg.startsWith("--file"))) {
        let fileArg: string | undefined;
        if (arg.startsWith("--file=")) fileArg = arg.slice(7);
        else if (arg === "--file") fileArg = args[++i];
        else fileArg = arg.length > 2 ? arg.slice(2) : args[++i];
        if (fileArg && isPathEscapingWorkspace(fileArg, workspace, cwd)) return false;
        continue;
      }
      if (arg.startsWith("-")) {
        if (arg.includes("=")) {
          if (isPathEscapingWorkspace(arg.slice(arg.indexOf("=") + 1), workspace, cwd)) return false;
          continue;
        }
        // A "flag" that's really an existing file (`-escapedFile`) is still a path.
        if (!isExistingPath(arg, cwd)) continue;
      }
    }
    if (isPathEscapingWorkspace(arg, workspace, cwd)) return false;
  }
  return true;
}

function isSafeToCallWithExec(args: readonly string[], cwd: string, workspaceRoot: string, options: SafetyOptions): boolean {
  const cmd = args[0];
  if (cmd === undefined) return false;
  const realpath = options.realpath ?? realpathDefault;
  const workspace = canonicalPath(workspaceRoot, { realpath });
  const effectiveCwd = canonicalPath(cwd, { realpath });
  if (!isSubpath(workspace, effectiveCwd)) return false;

  if (SAFE_COMMANDS.has(cmd)) {
    if (cmd === "cd") {
      let hasPath = false;
      for (const arg of args.slice(1)) {
        if (arg.startsWith("-")) continue;
        hasPath = true;
        if (isPathEscapingWorkspace(arg, workspace, effectiveCwd)) return false;
      }
      if (!hasPath && isPathEscapingWorkspace("~", workspace, effectiveCwd)) return false;
      return true;
    }
    if (FILE_READING_COMMANDS.has(cmd)) return readArgsStayInside(args, workspace, effectiveCwd, false);
    if (cmd === "grep") return readArgsStayInside(args, workspace, effectiveCwd, true);
    return true;
  }

  if (cmd === "base64") {
    if (base64WritesOutput(args)) return false;
    return args.slice(1).every((arg) => arg.startsWith("-") || !isPathEscapingWorkspace(arg, workspace, effectiveCwd));
  }

  if (cmd === "find") {
    if (args.some((arg) => FIND_UNSAFE.has(arg))) return false;
    return args.slice(1).every((arg) => arg.startsWith("-") || !isPathEscapingWorkspace(arg, workspace, effectiveCwd));
  }

  if (isRipgrepCommand(cmd)) {
    if (!isTrustedCommandPath(cmd, options)) return false;
    if (rgHasUnsafeArgs(args)) return false;
    return readArgsStayInside(args, workspace, effectiveCwd, true);
  }

  if (cmd === "git") {
    if (gitHasConfigOverrideGlobalOption(args)) return false;
    const { idx, subcommand } = findGitSubcommand(args, ["status", "log", "diff", "show", "branch"]);
    if (!subcommand) return false;
    const subcommandArgs = args.slice(idx + 1);
    if (["status", "log", "diff", "show"].includes(subcommand)) return gitSubcommandArgsAreReadOnly(subcommandArgs);
    if (subcommand === "branch") return gitSubcommandArgsAreReadOnly(subcommandArgs) && gitBranchIsReadOnly(subcommandArgs);
    return false;
  }

  if (cmd === "sed") {
    // Only `sed -n {N|M,N}p [file]`.
    if (args.length <= 4 && args[1] === "-n" && isValidSedNArg(args[2])) {
      const file = args[3];
      return !(file && isPathEscapingWorkspace(file, workspace, effectiveCwd));
    }
    return false;
  }

  return false;
}

function base64WritesOutput(args: readonly string[]): boolean {
  return args.slice(1).some((arg) => arg === "-o" || arg === "--output" || arg.startsWith("--output=") || (arg.startsWith("-o") && arg !== "-o"));
}

function rgHasUnsafeArgs(args: readonly string[]): boolean {
  return args.slice(1).some((arg) => RG_UNSAFE_WITHOUT_ARGS.has(arg) || RG_UNSAFE_WITH_ARGS.some((option) => arg === option || arg.startsWith(`${option}=`)));
}

/** The git subcommand, skipping global options such as `-c` and `--git-dir`. */
export function findGitSubcommand(args: readonly string[], subcommands: readonly string[] | null): { idx: number; subcommand: string | null } {
  let skipNext = false;
  for (let idx = 1; idx < args.length; idx++) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    const arg = args[idx] ?? "";
    if (
      arg.startsWith("--config-env=") ||
      arg.startsWith("--exec-path=") ||
      arg.startsWith("--git-dir=") ||
      arg.startsWith("--namespace=") ||
      arg.startsWith("--super-prefix=") ||
      arg.startsWith("--work-tree=") ||
      ((arg.startsWith("-C") || arg.startsWith("-c")) && arg.length > 2)
    ) {
      continue;
    }
    if (["-C", "-c", "--config-env", "--exec-path", "--git-dir", "--namespace", "--super-prefix", "--work-tree"].includes(arg)) {
      skipNext = true;
      continue;
    }
    if (arg === "--" || arg.startsWith("-")) continue;
    // Mermaide: `null` accepts any subcommand, for the push floor.
    if (subcommands === null || subcommands.includes(arg)) return { idx, subcommand: arg };
    return { idx: -1, subcommand: null };
  }
  return { idx: -1, subcommand: null };
}

/** `-c` and `--config-env` can make git run arbitrary programs through its config. */
function gitHasConfigOverrideGlobalOption(args: readonly string[]): boolean {
  return args.some((arg) => arg === "-c" || arg === "--config-env" || (arg.startsWith("-c") && arg.length > 2) || arg.startsWith("--config-env="));
}

/** Flags that make `git log`/`diff`/`show` write files or run programs. */
function gitSubcommandArgsAreReadOnly(args: readonly string[]): boolean {
  const unsafe = new Set(["--output", "--ext-diff", "--textconv", "--exec", "--paginate"]);
  return !args.some((arg) => unsafe.has(arg) || arg.startsWith("--output=") || arg.startsWith("--exec="));
}

/** `git branch` that only lists branches. */
function gitBranchIsReadOnly(args: readonly string[]): boolean {
  if (args.length === 0) return true;
  let sawReadOnlyFlag = false;
  for (const arg of args) {
    if (["--list", "-l", "--show-current", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose"].includes(arg)) sawReadOnlyFlag = true;
    else if (arg.startsWith("--format=")) sawReadOnlyFlag = true;
    else return false;
  }
  return sawReadOnlyFlag;
}

/** `10p` or `5,10p`: sed's line printing, and nothing else. */
function isValidSedNArg(arg: string | undefined): boolean {
  if (!arg || !arg.endsWith("p")) return false;
  const parts = arg.slice(0, -1).split(",");
  if (parts.length === 1) return /^\d+$/.test(parts[0] ?? "");
  if (parts.length === 2) return /^\d+$/.test(parts[0] ?? "") && /^\d+$/.test(parts[1] ?? "");
  return false;
}

/**
 * Whether a command is known to be dangerous, so it always needs the user's confirmation:
 * `rm -rf`, `ln -s`, `find -exec`, and flags that make read commands run programs.
 */
export function isDangerousCommand(args: readonly string[]): boolean {
  const cmd = args[0];
  if (cmd === undefined) return false;
  if (cmd === "ln") {
    const symbolic = args.some((arg) => arg === "-s" || arg === "--symbolic" || (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("s")));
    if (symbolic) return true;
  }
  if (cmd === "rm") return args[1] === "-f" || args[1] === "-rf" || args[1] === "-fr";
  if (cmd === "sudo") return isDangerousCommand(args.slice(1));
  if (cmd === "find") return args.some((arg) => FIND_UNSAFE.has(arg));
  if (isRipgrepCommand(cmd)) return rgHasUnsafeArgs(args);
  if (cmd === "git") {
    if (gitHasConfigOverrideGlobalOption(args)) return true;
    const { idx, subcommand } = findGitSubcommand(args, ["status", "log", "diff", "show", "branch"]);
    if (!subcommand) return false;
    const subcommandArgs = args.slice(idx + 1);
    if (["status", "log", "diff", "show"].includes(subcommand)) return !gitSubcommandArgsAreReadOnly(subcommandArgs);
    if (subcommand === "branch") return !(gitSubcommandArgsAreReadOnly(subcommandArgs) && gitBranchIsReadOnly(subcommandArgs));
    return false;
  }
  if (cmd === "base64") return base64WritesOutput(args);
  return false;
}
