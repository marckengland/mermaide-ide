// The Core's tool set (task 3.9): question, read, write, ls, glob, grep, shell, and lsp here, plus
// the extras the Core passes (`steering_load`, task 4.3); the
// engine adds todo and task (it owns their state). Every call goes through the engine's tool-action
// pipeline: exclusion, policy, PreToolUse, checkpoint, execution, redaction, PostToolUse.
//
// Excluded files (R38, the policy's Exclusion service) are refused by the file tools, left out of
// their listings and search results, and denied to sandboxed processes by the profile.
//
// Processes the tools start: the shell runs in node-pty inside the OS sandbox with the policy's
// profile, and resolves `$env:` references with the keychain, then the environment, telling the
// Core's redactor each value. Language servers start the same way (secrets, filtered env), and in
// the sandbox when their config asks for it.
import { editDiagnostics } from "./edit-diagnostics.ts";
import { spawn } from "node:child_process";
import { questionTool, type Tool } from "@mermaide/engine";
import { DiagnosticsHub, LspService, type LaunchServer } from "@mermaide/lsp";
import { environmentLookup, keychainLookup, SecretReferences, type Exclusion, type PolicyEngine, type Redactor } from "@mermaide/policy";
import { profileFromFloors, spawnTarget, type Sandbox } from "@mermaide/sandbox";
import { commandEnv, EditWorkspace, editTool, applyPatchTool, ProcessManager, processTools, FileWatcher, globTool, grepTool, lsTool, lspTool, outputQueryTool, readTool, shellTool, Workspace, writeTool, type ToolOutputStore } from "@mermaide/tools";
import type { Logger } from "pino";

export interface CoreTools {
  readonly tools: readonly Tool[];
  readonly watcher: FileWatcher;
  readonly lsp: LspService;
  readonly diagnostics: DiagnosticsHub;
  readonly edits: EditWorkspace;
  readonly processes: ProcessManager;
  readonly outputStore?: ToolOutputStore;
  close(): Promise<void>;
}

export interface CoreToolsInput {
  readonly workspace: string;
  readonly permissions: PolicyEngine;
  readonly sandbox: Sandbox;
  readonly redactor: Redactor;
  readonly keychain: Parameters<typeof keychainLookup>[0];
  readonly logger: Logger;
  readonly env?: NodeJS.ProcessEnv;
  /** The hard-deny exclusion (R38). Without it nothing is excluded. */
  readonly exclusion?: Exclusion;
  /** More tools that go through the same pipeline (`steering_load`, task 4.3). */
  readonly extra?: readonly Tool[];
  readonly outputStore?: ToolOutputStore;
  readonly onProcessesChanged?: () => void;
  readonly sessionActive?: (id: string) => boolean;
  readonly repairEdit?: import("@mermaide/tools").EditWorkspaceOptions["repair"];
}

export function coreTools(input: CoreToolsInput): CoreTools {
  const env = input.env ?? process.env;
  const workspace = new Workspace(input.workspace);
  const secrets = new SecretReferences({ lookups: [keychainLookup(input.keychain), environmentLookup(env)], known: input.redactor });
  const { exclusion } = input;
  const profile = () => profileFromFloors(input.permissions.floors, exclusion ? { excluded: exclusion.excludedPaths() } : {});
  // The sandbox's own mount targets (an empty `.mermaide/lock.json` on Linux while a command runs) aren't edits.
  const watcher = new FileWatcher({ root: workspace.root, isArtifact: (file) => input.sandbox.isHostArtifact(file), log: (message, data) => input.logger.warn(data, message) });
  // A change in the workspace may add an excluded file or an exclusion file: walk again next time.
  if (exclusion) watcher.onChange(() => exclusion.invalidate());
  // Search leaves out files the policy wouldn't let the agent read (`.env*`, keys; R10.3).
  const readDenied = (file: string) => input.permissions.evaluate({ kind: "read", target: file }).decision === "deny";
  const canReportEdit = (file: string) => !exclusion?.excluded(file).excluded && !readDenied(file);
  const timeout = Number.parseInt(env.MERMAIDE_SHELL_TIMEOUT_SEC ?? "", 10);

  const launch: LaunchServer = async (config, root) => {
    const prepared = await secrets.prepare({ args: [config.command, ...config.args], ...(config.env ? { env: config.env } : {}) }, commandEnv(env));
    if (!prepared.ok) throw new Error(prepared.error.message);
    const target = spawnTarget(prepared.value, { cwd: root });
    const wrapped = config.sandbox ? await input.sandbox.wrap(target, profile(), { label: `lsp:${config.id}` }) : { command: target.file, args: target.args, env: target.env, cwd: target.cwd, release: () => Promise.resolve() };
    const child = spawn(wrapped.command, [...wrapped.args], { cwd: wrapped.cwd, env: { ...wrapped.env }, stdio: ["pipe", "pipe", "pipe"] });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve())).then(() => wrapped.release());
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", (error) => {
        void wrapped.release();
        reject(error);
      });
    });
    child.stderr.resume();
    input.logger.info({ server: config.id, sandboxed: config.sandbox === true }, "language server started");
    return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, kill: () => void child.kill("SIGKILL"), exited };
  };
  const lsp = new LspService({ root: workspace.root, launch, env });
  const diagnostics = new DiagnosticsHub();
  const rewriteTokens = Number.parseInt(env.MERMAIDE_MAX_REWRITE_TOKENS ?? "", 10);
  const edits = new EditWorkspace({ workspace, readDenied, ...(exclusion ? { exclusion } : {}), ...(Number.isSafeInteger(rewriteTokens) && rewriteTokens > 0 ? { maxRewriteTokens: rewriteTokens } : {}), diagnostics: editDiagnostics(lsp), ...(input.repairEdit ? { repair: input.repairEdit } : {}) });
  let shellArgs: string[] = [];
  try { const value: unknown = JSON.parse(env.MERMAIDE_SHELL_ARGS ?? "[]"); if (Array.isArray(value) && value.length <= 100 && value.every((arg) => typeof arg === "string" && arg.length < 4096 && !arg.includes("\0"))) shellArgs = value; } catch {}
  const shell = env.MERMAIDE_SHELL?.trim() || undefined;
  const processes = new ProcessManager({ workspace, sandbox: input.sandbox, profile, secrets, redact: (text) => input.redactor.redact(text).text, env, shellArgs, ...(shell ? { shell } : {}), ...(Number.isFinite(timeout) && timeout > 0 ? { defaultTimeoutSec: Math.min(timeout, 600) } : {}), ...(input.onProcessesChanged ? { onChange: input.onProcessesChanged } : {}), ...(input.sessionActive ? { sessionActive: input.sessionActive } : {}) });

  const tools: Tool[] = [
    questionTool,
    ...(input.outputStore ? [outputQueryTool(input.outputStore)] : []),
    readTool({ workspace, readDenied, edits, ...(exclusion ? { exclusion } : {}) }),
    editTool({ workspace, readDenied, edits, ...(exclusion ? { exclusion } : {}) }),
    applyPatchTool({ workspace, readDenied, edits, ...(exclusion ? { exclusion } : {}) }),
    ...processTools(processes),
    writeTool({ workspace, edits, ...(exclusion ? { exclusion } : {}) }),
    lsTool({ workspace, readDenied, ...(exclusion ? { exclusion } : {}) }),
    globTool({ workspace, readDenied, ...(exclusion ? { exclusion } : {}) }),
    grepTool({ workspace, readDenied, ...(exclusion ? { exclusion } : {}) }),
    shellTool({ workspace, sandbox: input.sandbox, profile, secrets, watcher, canReportEdit, env, shellArgs, ...(shell ? { shell } : {}), ...(Number.isFinite(timeout) && timeout > 0 ? { defaultTimeoutSec: timeout } : {}) }),
    lspTool({ workspace, hub: diagnostics, lsp }),
    ...(input.extra ?? []),
  ];
  return {
    tools,
    watcher,
    lsp,
    diagnostics,
    edits,
    processes,
    ...(input.outputStore ? { outputStore: input.outputStore } : {}),
    close: async () => {
      await Promise.all([watcher.close(), lsp.close(), processes.close()]);
    },
  };
}
