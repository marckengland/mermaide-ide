import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { isKnownSafeCommand } from "./command-safety.ts";
import { resolveTarget } from "./floors.ts";
import { pathBelow } from "./paths.ts";
import type { PolicyAction, PolicyEngine } from "./policy.ts";
import type { CompiledPolicy } from "./rules.ts";
import { PERMISSION_KINDS, type PermissionKind } from "./schema.ts";
import { analyzeShell } from "./shell.ts";
import { findUntrustedFlags, type UntrustedContextData } from "./untrusted.ts";

export interface ReviewerSettings {
  readonly enabled: boolean;
  readonly kinds: readonly PermissionKind[];
  readonly maxDenials: number;
  readonly identity: string;
}

/** Key order does not change an approval's binding. Functions are compiled matchers, never inputs. */
function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  return `{${Object.entries(value).filter(([, item]) => item !== undefined && typeof item !== "function").sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`;
}

const digest = (value: unknown): string => createHash("sha256").update(stable(value)).digest("hex");

/** Only explicit fields in native workspace/user layers confer reviewer authority. */
export function reviewerSettings(policy: CompiledPolicy): ReviewerSettings {
  let enabled = false;
  let kinds: readonly PermissionKind[] = [];
  let maxDenials = 3;
  for (const source of ["workspace", "user"] as const) for (const layer of policy.layers) {
    if (layer.origin !== "mermaide" || layer.source !== source || !layer.reviewer) continue;
    enabled = layer.reviewer.enabled ?? enabled;
    kinds = layer.reviewer.kinds ?? kinds;
    maxDenials = layer.reviewer.maxDenials ?? maxDenials;
  }
  if (policy.layers.some((layer) => layer.broken !== null)) enabled = false;
  return { enabled, kinds: [...kinds], maxDenials, identity: digest(policy) };
}

export interface ReviewerEligibilityInput {
  readonly name: string;
  readonly args: unknown;
  readonly effect: string;
  readonly actions?: readonly PolicyAction[] | undefined;
  readonly untrusted?: UntrustedContextData | undefined;
}

export interface ReviewerEligibility {
  readonly eligible: boolean;
  readonly reason: string;
  readonly identity: string;
  readonly actionHash: string;
  readonly settings: ReturnType<typeof reviewerSettings>;
}

// Files which can change execution, permissions, instructions or credentials always ask a person.
const CONTROL_FOLDERS = new Set([".git", ".mermaide", ".kiro", ".vscode", ".github", ".gitlab", ".circleci", ".devcontainer", ".idea", ".claude", ".codex", ".agents", ".husky", "node_modules", ".ssh", ".aws", ".azure", ".kube", ".gnupg", "scripts", "bin", "build"]);
const CONTROL_NAMES = /^(?:agents(?:\..+)?|claude(?:\..+)?|skill(?:\..+)?|package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|makefile|gnumakefile|justfile|jenkinsfile|azure-pipelines\.ya?ml|cmakelists\.txt|dockerfile(?:\..+)?|compose\..+|docker-compose\..+|cargo\.(?:toml|lock)|pyproject\.toml|requirements(?:\..+)?|pipfile(?:\.lock)?|gemfile(?:\.lock)?|go\.(?:mod|sum)|setup\.(?:py|cfg)|deno\.(?:jsonc?|lock)|tsconfig(?:\..+)?\.json|\.npmrc|\.yarnrc(?:\..+)?|\.pypirc|\.gitmodules|\.gitignore|\.gitattributes|\.gitconfig|\.bashrc|\.zshrc|\.profile)$/i;
const SECRET_NAME = /(?:^\.env(?:\.|$)|credentials?|secrets?|(?:^|[._-])(?:id_rsa|id_ed25519|token|password)(?:[._-]|$)|\.(?:pem|key|p12|pfx|keystore)$)/i;
const CONTROL_EXTENSION = /(?:\.config\.[^.]+$|\.lockb?$|\.(?:sh|bash|zsh|fish|cmd|bat|ps1|exe|com|dll|dylib|so)$)/i;

function protectedPath(relative: string): boolean {
  const parts = relative.split(path.sep);
  return parts.some((part) => part.startsWith(".") || CONTROL_FOLDERS.has(part.toLowerCase()) || CONTROL_NAMES.test(part) || SECRET_NAME.test(part) || CONTROL_EXTENSION.test(part));
}

/** Refuse symlinks, hardlinks and nonregular targets; hash bounded file contents for revalidation. */
function fileSnapshot(engine: PolicyEngine, target: string, cwd: string, write: boolean): unknown | undefined {
  const resolved = resolveTarget(target, cwd, engine.floors.home);
  if (!resolved.ok || resolved.absolute !== resolved.real) return undefined;
  const relative = pathBelow(engine.floors.workspace, resolved.absolute);
  if (!relative || protectedPath(relative)) return undefined;
  let current = engine.floors.workspace;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (info?.isSymbolicLink() || (current !== resolved.absolute && info && !info.isDirectory())) return undefined;
  }
  const info = lstatSync(resolved.absolute, { throwIfNoEntry: false });
  if (!info) return write ? { path: resolved.absolute, missing: true } : undefined;
  if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o111) !== 0 || info.size > 1024 * 1024) return undefined;
  const fd = openSync(resolved.absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    const same = (left: typeof opened, right: typeof opened) =>
      left.dev === right.dev && left.ino === right.ino && left.mode === right.mode &&
      left.nlink === right.nlink && left.size === right.size &&
      left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
    if (!opened.isFile() || !same(info, opened)) return undefined;
    // The extra byte detects growth without reading beyond the admitted size.
    const buffer = Buffer.alloc(opened.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const count = readSync(fd, buffer, total, buffer.length - total, total);
      if (!count) break;
      total += count;
    }
    const content = buffer.subarray(0, total), after = fstatSync(fd);
    const current = lstatSync(resolved.absolute, { throwIfNoEntry: false });
    if (total !== opened.size || !same(opened, after) || !current?.isFile() || !same(after, current)) return undefined;
    const text = content.toString("utf8");
    if (!Buffer.from(text).equals(content) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text) || text.startsWith("#!")) return undefined;
    return { path: resolved.absolute, dev: opened.dev, ino: opened.ino, mode: opened.mode, size: opened.size, mtime: opened.mtimeMs, ctime: opened.ctimeMs, content: createHash("sha256").update(content).digest("hex") };
  } finally { closeSync(fd); }
}

function safeCwd(engine: PolicyEngine, cwd: string): boolean {
  const resolved = resolveTarget(cwd, engine.floors.workspace, engine.floors.home);
  if (!resolved.ok || resolved.absolute !== resolved.real || pathBelow(engine.floors.workspace, resolved.absolute) === undefined) return false;
  return lstatSync(resolved.absolute, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** A narrow subset of the production safety table, with every file operand checked separately. */
function shellSnapshots(engine: PolicyEngine, command: string, cwd: string): unknown[] | undefined {
  const analysis = analyzeShell(command);
  const simple = analysis.commands[0];
  if (!analysis.parsed || analysis.asks.length || analysis.redirects.length || analysis.commands.length !== 1 || !simple || simple.origin !== "command" || simple.wrappers.length || simple.dynamic.some(Boolean) || simple.text.trim() !== command.trim()) return undefined;
  const argv = simple.argv;
  if (argv.some((word) => !/^[a-zA-Z0-9_./+-]+$/.test(word)) || !isKnownSafeCommand(argv, cwd, engine.floors.workspace)) return undefined;
  const name = argv[0];
  if (["pwd", "id", "whoami", "uname", "true", "false"].includes(name ?? "")) return [];
  if (!["cat", "nl", "head", "tail", "wc"].includes(name ?? "")) return undefined;
  const files: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-n" && (name === "head" || name === "tail")) {
      if (!/^\d+$/.test(argv[++i] ?? "")) return undefined;
    } else if (arg.startsWith("-")) {
      if (!/^-[A-Za-z]+$/.test(arg) || arg === "-") return undefined;
    } else files.push(arg);
  }
  if (!files.length) return undefined;
  const snapshots = files.map((file) => fileSnapshot(engine, file, cwd, false));
  return snapshots.some((snapshot) => snapshot === undefined) ? undefined : snapshots;
}

/** Advisory admission only: the caller must retain agent, exclusion, hook, checkpoint and execution gates. */
export function reviewerEligibility(engine: PolicyEngine, input: ReviewerEligibilityInput): ReviewerEligibility {
  const settings = reviewerSettings(engine.policy);
  const result = (eligible: boolean, reason: string, actionHash = ""): ReviewerEligibility => ({ eligible, reason, identity: settings.identity, actionHash, settings });
  if (!settings.enabled || !settings.kinds.length) return result(false, "Model review is disabled for this action.");
  try {
    const actions = input.actions;
    if (!actions?.length || !input.args || typeof input.args !== "object" || Array.isArray(input.args)) return result(false, "No valid declared permission actions.");
    const args = input.args as Record<string, unknown>;
    const read = input.name === "read" && input.effect === "read-only";
    const write = ["write", "edit", "apply_patch"].includes(input.name) && input.effect === "idempotent";
    const shell = input.name === "shell" && input.effect === "side-effect";
    if (!read && !write && !shell) return result(false, "This tool has no supported risk classifier.");
    if (write && [args.content, args.newText, args.patch].some((text) => typeof text === "string" && /(?:^|\n)\+?#!/.test(text))) return result(false, "Executable files require human approval.");
    let asks = 0;
    const snapshots: unknown[] = [];
    for (const action of actions) {
      if (!action || !PERMISSION_KINDS.includes(action.kind) || typeof action.target !== "string" || !action.target || (action.cwd !== undefined && typeof action.cwd !== "string")) return result(false, "Invalid declared permission action.");
      const cwd = path.resolve(engine.floors.workspace, action.cwd ?? ".");
      if (!safeCwd(engine, cwd)) return result(false, "The working directory is not admitted.");
      const contexts = [input.untrusted, action.untrusted].filter((context): context is UntrustedContextData => context !== undefined);
      if (contexts.some((context) => findUntrustedFlags(action.target, context).length > 0)) return result(false, "Arguments copied from untrusted output require human approval.");
      const verdict = engine.evaluate({ ...action, ...(input.untrusted ? { untrusted: input.untrusted } : {}) });
      if (verdict.decision === "deny") return result(false, "Current policy denies an action.");
      if (verdict.decision === "ask") {
        if (!["default", "rule"].includes(verdict.source) || !verdict.suggestions.length || !settings.kinds.includes(action.kind)) return result(false, "This ask cannot be settled by model review.");
        asks++;
      }
      if (shell) {
        if (actions.length !== 1 || action.kind !== "shell" || args.command !== action.target || path.resolve(engine.floors.workspace, typeof args.cwd === "string" ? args.cwd : ".") !== cwd) return result(false, "Shell declaration does not match its arguments.");
        const files = shellSnapshots(engine, action.target, cwd);
        if (!files) return result(false, "The shell command is not proven read-only and bounded.");
        snapshots.push(...files);
      } else {
        if (action.kind !== "read" && !(write && action.kind === "write")) return result(false, "Unsupported file action.");
        if (input.name !== "apply_patch" && args.path !== action.target) return result(false, "File declaration does not match its arguments.");
        // The production edit tools also declare reads for newly added files.
        const snapshot = fileSnapshot(engine, action.target, cwd, write);
        if (!snapshot) return result(false, "The file is protected, outside the workspace, or not a bounded regular file.");
        snapshots.push(snapshot);
      }
    }
    if (!asks) return result(false, "No action needs model review.");
    return result(true, "Only supported low-risk, settleable asks remain.", digest({ name: input.name, args: input.args, effect: input.effect, actions: actions.map(({ kind, target, cwd }) => ({ kind, target, cwd })), workspace: engine.floors.workspace, snapshots }));
  } catch {
    return result(false, "The action could not be classified safely.");
  }
}
