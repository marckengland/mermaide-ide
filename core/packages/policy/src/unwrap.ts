// Copyright (c) 2024-2025 DeepSeek-TUI Contributors
// SPDX-License-Identifier: MIT
// Ported from: Hmbown/Codewhale@5765d80278f7184d187fa6682ba96b403a006523 crates/execpolicy/src/command_safety.rs
//
// Modified by the Mermaide contributors: `unwrap_to_effective_tokens` (with `primary_token_index`,
// `skip_passthrough_prefix`, `looks_like_numeric_operand`, and `command_word`) in TypeScript. A
// shell's `-c` payload isn't re-split here: `unwrap` stops and reports it, and shell.ts parses the
// payload with tree-sitter as a command line of its own. `eval` is reported the same way, and so
// is a shell that reads its script from stdin (`curl … | sh`), and so is `source` or `.` of
// `/dev/stdin`, `/dev/fd/N` or `/proc/self/fd/N`. `exec` and `builtin` are passthrough wrappers
// too, and wrapper flags known to take a value (`sudo -u root`, `xargs -I {}`) skip that value.
// Taken as-is: the wrapper tables, the depth limit of 8 (past it, fail closed), leading `NAME=value`
// assignments and `env` with its flags skipped, the numeric operand of `timeout`, `nice`, and
// `ionice`, and the command word folded to its basename.
import { isEnvAssignment } from "./deny-match.ts";

export const MAX_WRAPPER_DEPTH = 8;

/** Wrappers that pass their remaining arguments on to another command. */
const ARGV_PASSTHROUGH_WRAPPERS = new Set(["sudo", "doas", "command", "builtin", "nice", "ionice", "nohup", "stdbuf", "setsid", "time", "timeout", "xargs", "exec"]);

/** Mermaide: files that are a descriptor of the shell itself, so `source /dev/stdin` runs what's fed to it. */
const DESCRIPTOR_FILE = /^(?:\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/self\/fd\/\d+)$/;

/** Shells whose `-c` payload is a whole command line in its own right. */
export const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "fish"]);

/** Fold `/usr/bin/rm` and `C:\Windows\System32\rm.exe` down to `rm`. */
export function commandWord(token: string): string {
  const base = token.split(/[/\\]/).pop() ?? token;
  return process.platform === "win32" ? (base.endsWith(".exe") ? base.slice(0, -4) : base).toLowerCase() : base;
}

function primaryTokenIndex(tokens: readonly string[]): number | undefined {
  let idx = 0;
  while (idx < tokens.length) {
    const token = tokens[idx] ?? "";
    if (commandWord(token) === "env") {
      idx++;
      while (idx < tokens.length && ((tokens[idx] ?? "").startsWith("-") || isEnvAssignment(tokens[idx] ?? ""))) idx++;
      continue;
    }
    if (isEnvAssignment(token)) {
      idx++;
      continue;
    }
    return idx;
  }
  return undefined;
}

const looksLikeNumericOperand = (token: string): boolean => {
  const trimmed = token.replace(/[A-Za-z]+$/, "");
  return trimmed.length > 0 && /^[0-9.]+$/.test(trimmed);
};

/** Mermaide: wrapper flags that take the next word as their value (`sudo -u root`, `xargs -I {}`). */
const FLAGS_WITH_VALUE: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-U", "--user", "--group", "--chdir", "--host", "--prompt", "--role", "--type", "--other-user"]),
  doas: new Set(["-u", "-C"]),
  xargs: new Set(["-I", "-i", "-n", "-P", "-L", "-l", "-d", "-E", "-e", "-s", "-a", "--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-lines", "--max-chars", "--replace"]),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  nice: new Set(["-n", "--adjustment"]),
  ionice: new Set(["-c", "-n", "-p", "-P", "-u", "--class", "--classdata"]),
  stdbuf: new Set(["-i", "-o", "-e"]),
};

/** `timeout 10 rm` and `nice -n 19 rm` put a numeric operand after the flags. */
function skipPassthroughPrefix(wrapper: string, args: readonly string[]): string[] {
  const withValue = FLAGS_WITH_VALUE[wrapper];
  let i = 0;
  while (i < args.length && (args[i] ?? "").startsWith("-")) {
    const flag = args[i] ?? "";
    i += withValue?.has(flag) ? 2 : 1;
  }
  if ((wrapper === "timeout" || wrapper === "nice" || wrapper === "ionice") && i < args.length && looksLikeNumericOperand(args[i] ?? "")) i++;
  return args.slice(i);
}

/** What runs once the wrappers are peeled off. */
export type Unwrapped =
  /** A plain command: its argv, command word folded to its basename. */
  | { readonly kind: "command"; readonly argv: readonly string[]; readonly wrappers: readonly string[] }
  /** `bash -c 'payload'` or `eval payload`: a command line that shell.ts parses on its own. */
  | { readonly kind: "script"; readonly via: "shell" | "eval"; readonly script: string; readonly wrappers: readonly string[] }
  /** A shell with no `-c` and no script file, or `source /dev/stdin` (`/dev/fd/N`): it runs whatever it's fed. */
  | { readonly kind: "stdin_shell"; readonly argv: readonly string[]; readonly wrappers: readonly string[] }
  /** Nested past the depth limit: treat as dangerous, never as "nothing found". */
  | { readonly kind: "too_deep"; readonly wrappers: readonly string[] };

/** Whether a shell flag carries `c` (`-c`, `-lc`, `-ec`). */
const isCommandFlag = (token: string): boolean => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(token);

/** Peel passthrough wrappers and assignments down to the command that actually runs. */
export function unwrap(tokens: readonly string[]): Unwrapped {
  let current = [...tokens];
  const wrappers: string[] = [];
  for (let depth = 0; depth < MAX_WRAPPER_DEPTH; depth++) {
    const start = primaryTokenIndex(current);
    if (start === undefined) return { kind: "command", argv: [], wrappers };
    const word = commandWord(current[start] ?? "");
    const rest = current.slice(start + 1);
    if (SHELL_WRAPPERS.has(word)) {
      const flagAt = rest.findIndex(isCommandFlag);
      if (flagAt >= 0) {
        const payload = rest[flagAt + 1];
        if (payload !== undefined) return { kind: "script", via: "shell", script: payload, wrappers: [...wrappers, word] };
      }
      // `bash`, `bash -s`, `bash -`: the script comes from stdin.
      const operands = rest.filter((token) => !token.startsWith("-"));
      if (operands.length === 0 || rest.includes("-s") || rest[0] === "-") return { kind: "stdin_shell", argv: [word, ...rest], wrappers: [...wrappers, word] };
      return { kind: "command", argv: [word, ...rest], wrappers };
    }
    if (word === "eval") return { kind: "script", via: "eval", script: rest.join(" "), wrappers: [...wrappers, word] };
    // Mermaide: `source /dev/stdin <<< cmd` and `. /dev/fd/3 3<<< cmd` run the fed text, like `bash <<< cmd`.
    if ((word === "source" || word === ".") && DESCRIPTOR_FILE.test((rest[0] === "--" ? rest[1] : rest[0]) ?? "")) return { kind: "stdin_shell", argv: [word, ...rest], wrappers: [...wrappers, word] };
    // Mermaide: `command -v git` looks a command up; it doesn't run it.
    if (word === "command") {
      const flags = rest.slice(0, Math.max(0, rest.findIndex((token) => !token.startsWith("-")))).filter((token) => token !== "--");
      if (flags.some((flag) => /^-[a-zA-Z]*[vV]/.test(flag))) return { kind: "command", argv: [word, ...rest], wrappers };
    }
    if (ARGV_PASSTHROUGH_WRAPPERS.has(word)) {
      const inner = skipPassthroughPrefix(word, rest);
      if (inner.length === 0) return { kind: "command", argv: [word, ...rest], wrappers };
      wrappers.push(word);
      current = inner;
      continue;
    }
    return { kind: "command", argv: [word, ...rest], wrappers };
  }
  return { kind: "too_deep", wrappers };
}
