import { parsePackageArgs } from "./packages/args.ts";
import {RemoteTarget} from "./remote/target.ts";
import { parseSurfaces } from "./surfaces/command.ts";
import { parseMonitors } from "./monitors/command.ts";
import { parseRunArgs, type RunArgs } from "./run/args.ts";
import { parseGitHookArgs, type HookArgs } from './git-workflow/hook-args.ts';
import { parseReviewArgs } from "./code-review/args.ts";
import { parseArgs } from "node:util";
import { z } from "zod";
import { parseData, type DataArgs } from "./data-args.ts";
import { SessionId } from "@mermaide/protocol";

const ServeArgs = z.object({
  hostname: z.literal("127.0.0.1", { message: "the Core only binds to 127.0.0.1" }).default("127.0.0.1"),
  port: z.coerce.number().int().min(0).max(65_535).default(0),
  dataDir: z.string().min(1).optional(),
  workspace: z.string().min(1).optional(),
  handshake: z.boolean().default(false),
  tokenFd: z.coerce.number().int().min(3).max(32).optional(),
  runConfig: z.string().min(1).optional(),
  diagnosticsOnly: z.boolean().optional(),
  service: z.boolean().optional(),
  logLevel: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

const DogfoodArgs = z.object({
  dataDir: z.string().min(1).optional(),
  json: z.boolean().default(false),
});

const InteractiveArgs = z.object({ workspace: z.string().min(1).max(4096).optional(), dataDir: z.string().min(1).max(4096).optional(), sessionId: SessionId.optional(),ssh:z.string().optional(),remoteCore:z.string().optional(),remoteDataDir:z.string().optional(),sshConfig:z.string().optional() });

export type Command =
  | { readonly kind: "pack" | "publish"; readonly args: import("./packages/args.ts").PackageArgs }
  | {readonly kind:"audit";readonly args:import("./audit/command.ts").AuditArgs}
  | { readonly kind: "surfaces"; readonly args: import("./surfaces/command.ts").SurfacesArgs }
  | {readonly kind:"remote-attach";readonly args:import("./remote/bootstrap.ts").RemoteAttachOptions}
  | { readonly kind: "daemon"; readonly args: { action: "install" | "start" | "stop" | "status" | "uninstall" | "run"; workspace?: string; dataDir?: string; json: boolean } }
  | { readonly kind: "monitors"; readonly args: import("./monitors/command.ts").MonitorsArgs }
  | { readonly kind: "jobs"; readonly args: import("./jobs.ts").JobsArgs }
  | { readonly kind: "doctor"; readonly args: { workspace?: string; dataDir?: string; json: boolean } }
  | { readonly kind: "run"; readonly args: RunArgs }
  | { readonly kind: "hook-run"; readonly args: HookArgs }
  | { readonly kind: "review"; readonly args: ReturnType<typeof parseReviewArgs> }
  | { readonly kind: "serve"; readonly args: z.infer<typeof ServeArgs> }
  | { readonly kind: "acp"; readonly args: { workspace?: string; dataDir?: string } }
  | { readonly kind: "chat" | "attach"; readonly args: z.infer<typeof InteractiveArgs> }
  | { readonly kind: "dogfood"; readonly args: z.infer<typeof DogfoodArgs> }
  | { readonly kind: "data"; readonly args: DataArgs }
  | { readonly kind: "version" }
  | { readonly kind: "help" };

export const TOKEN_ENV = "MERMAIDE_CORE_TOKEN";

export const USAGE = `Usage: mermaide <command>

  pack <dir> --out <file.mpkg> --key-file <private.pem> [--json]
  publish <file.mpkg> --registry <owner/repo> [--dry-run | --confirm <sha256>] [--token-ref <reference>] [--data-dir <dir>] [--json]
  daemon install|start|stop|status|uninstall [--workspace <dir>] [--data-dir <dir>] [--json]
        Manage the opt-in user service for this workspace.

Commands:
  audit [--verify] [--json] [--limit 1..100] [--before <sequence>] [--workspace <dir>] [--data-dir <dir>]
  surfaces status|configure|disable <provider>|secret <messaging:reference> [--workspace <dir>] [--data-dir <dir>]
        Configure optional private-chat bots. Configure reads JSON with keychain references on stdin.
  monitors list|add <file>|enable <id>|disable <id>|remove <id> [--revision <n>] [--workspace <dir>] [--data-dir <dir>] [--json]
  jobs [list|pause|resume|cancel <id>] [--workspace <dir>] [--data-dir <dir>] [--json]
        Inspect or control durable work on an existing Core; pause drains active work.
  doctor [--json] [--workspace <dir>] [--data-dir <dir>]
        Diagnose setup with pass/warn/fail results and fixes. Never repairs, uploads or runs a model.
  run --prompt <text> | --task <spec>:<task> | --command <name and arguments> --policy <file> --budget <USD> [--json]
        Execute without a terminal; stop when an answer is required.
  hook-run PreCommit|PostCommit [--workspace <dir>] [--data-dir <dir>]
        Run reviewed Git hooks on the existing workspace Core.
  review --staged | --session <id> | --base <ref> [--head <ref>] | --pr <number> --base <ref>
        Independently review changes on the existing Core; --security, --json and --timeout <seconds> are optional.
  review --install-hook [--approve <hash>] [--workspace <dir>] [--data-dir <dir>]
        Preview an opt-in pre-commit hook, then install its exact approved script without replacing hooks.
  acp [--workspace <dir>] [--data-dir <dir>]
        Serve Agent Client Protocol over stdio for this workspace.
  chat [--workspace <dir>] [--data-dir <dir>] [--session <id>]
       [--ssh <host> --remote-core <remote-core-dir> --remote-data-dir <remote-dir> --ssh-config <file>]
        Open terminal chat, starting a Core only when this workspace has none.
  attach --session <id> [--workspace <dir>] [--data-dir <dir>]
        Resume a session on the existing Core through private local authentication.
  serve [--hostname 127.0.0.1] [--port 0] [--workspace <dir>] [--data-dir <dir>] [--handshake] [--log-level info]
        Start the Agent Core for a workspace (default: the current directory).
        Every request needs the bearer token from ${TOKEN_ENV} (43+ base64url characters).
        --handshake prints one JSON line {port, version, protocol, pid} on stdout once listening,
        and shuts the Core down cleanly when its stdin closes (how the IDE stops it).
  data summary [--data-dir <dir>] [--config-dir <dir>] [--json]
  data clean-plan <category> [--mode all|retention] [--data-dir <dir>] [--config-dir <dir>] [--json]
  data clean-apply <plan-id> --approve <hash> --confirm [--recovery keep|discard] [--data-dir <dir>] [--config-dir <dir>] [--json]
  data export <archive> [--data-dir <dir>] [--config-dir <dir>] [--json]
        Back up offline user data with a verified manifest; existing archives are preserved.
  data inspect <archive> [--json]
        Inspect the archive manifest and its approval hash without installing data.
  data import <archive> --approve <hash> [--overwrite] [--map-workspace <old-hash>=<dir>] [--data-dir <dir>] [--config-dir <dir>] [--json]
        Verify and migrate staged data, then install it with a recoverable journal.
  data recover [--data-dir <dir>] [--config-dir <dir>] [--json]
        Recover an interrupted import before opening the Core databases.
  data undo <recovery-id> [--data-dir <dir>] [--config-dir <dir>] [--json]
        Restore the previous data if installed files have not changed.
  dogfood [--data-dir <dir>] [--json]
        Print the dogfood gate report from this machine's local record (crash-free sessions,
        startup, overhead, idle CPU). The security corpora and the issue log need the source
        repository: run \`npm run dogfood:gate\` there for the full gate.
  version   Print the version.
  help      Show this help.
`;

/** Parse argv (without the node and script paths) into a command. CLI args are a boundary. */
export function parseCommand(argv: readonly string[]): { ok: true; command: Command } | { ok: false; message: string } {
  const [name, ...rest] = argv;
  if(name==="pack"||name==="publish"){try{return{ok:true,command:{kind:name,args:parsePackageArgs(name,rest)}};}catch{return{ok:false,message:"Use pack <dir> --out <file.mpkg> --key-file <private.pem>, or publish <file.mpkg> --registry <owner/repo> [--dry-run | --confirm <sha256>] [--token-ref <reference>]."};}}
  if (name === undefined || name === "help" || name === "--help" || name === "-h") return { ok: true, command: { kind: "help" } };
  if (name === "version" || name === "--version") return { ok: true, command: { kind: "version" } };
  if (name === "surfaces") { try { return { ok: true, command: { kind: "surfaces", args: parseSurfaces(rest) } }; } catch { return { ok: false, message: "Use surfaces status|configure|disable <slack|discord|telegram>|secret <messaging:reference> [--workspace <dir>] [--data-dir <dir>]." }; } }
  if(name==="daemon"&&rest[0]==="remote-attach"){
    try{const {values}=parseArgs({args:rest.slice(1),options:{workspace:{type:"string"},"data-dir":{type:"string"},"server-root":{type:"string"},commit:{type:"string"},"build-id":{type:"string"}},strict:true,allowPositionals:false});const workspace=z.string().min(1).parse(values.workspace);return {ok:true,command:{kind:"remote-attach",args:{workspace,...(values["data-dir"]?{dataDir:values["data-dir"]}:{}),...(values["server-root"]?{serverRoot:values["server-root"]}:{}),...(values.commit?{commit:values.commit}:{}),...(values["build-id"]?{buildId:values["build-id"]}:{})}}};}catch{return {ok:false,message:"Invalid private remote attachment arguments."};}
  }
  if (name === "daemon") {
    try {
      const action = z.enum(["install", "start", "stop", "status", "uninstall", "run"]).parse(rest[0]);
      const { values } = parseArgs({ args: rest.slice(1), options: { workspace: { type: "string" }, "data-dir": { type: "string" }, json: { type: "boolean", default: false } }, strict: true, allowPositionals: false });
      const parsed = InteractiveArgs.parse({ workspace: values.workspace, dataDir: values["data-dir"] });
      return { ok: true, command: { kind: "daemon", args: { action, ...(parsed.workspace ? { workspace: parsed.workspace } : {}), ...(parsed.dataDir ? { dataDir: parsed.dataDir } : {}), json: values.json ?? false } } };
    } catch { return { ok: false, message: "Use daemon install|start|stop|status|uninstall [--workspace <dir>] [--data-dir <dir>]." }; }
  }
  if (name === "monitors") { try { return {ok:true,command:{kind:"monitors",args:parseMonitors(rest)}}; } catch { return {ok:false,message:"Use monitors list|add <file>|enable <id>|disable <id>|remove <id> [--revision <n>] [--workspace <dir>] [--data-dir <dir>] [--json]."}; } }
  if (name === "jobs") {
    try {
      const {values,positionals} = parseArgs({args:rest,options:{workspace:{type:"string"},"data-dir":{type:"string"},json:{type:"boolean",default:false}},strict:true,allowPositionals:true});
      const action = z.enum(["list","pause","resume","cancel"]).parse(positionals[0] ?? "list");
      const id = action === "cancel" ? z.string().min(1).max(160).regex(/^[A-Za-z0-9:_-]+$/).parse(positionals[1]) : undefined;
      if (positionals.length > (action === "cancel" ? 2 : 1)) throw Error();
      const parsed = InteractiveArgs.omit({sessionId:true}).parse({workspace:values.workspace,dataDir:values["data-dir"]});
      return {ok:true,command:{kind:"jobs",args:{action,...(id ? {id} : {}),...(parsed.workspace ? {workspace:parsed.workspace} : {}),...(parsed.dataDir ? {dataDir:parsed.dataDir} : {}),json:values.json ?? false}}};
    } catch { return {ok:false,message:"Use jobs [list|pause|resume|cancel <id>] [--workspace <dir>] [--data-dir <dir>] [--json]."}; }
  }
  if(name === "audit"){
    try{const {values}=parseArgs({args:rest,options:{workspace:{type:"string"},"data-dir":{type:"string"},json:{type:"boolean",default:false},verify:{type:"boolean",default:false},limit:{type:"string"},before:{type:"string"}},strict:true,allowPositionals:false});
      const query=z.object({limit:z.coerce.number().int().min(1).max(100).optional(),before:z.coerce.number().int().positive().optional()}).parse({limit:values.limit,before:values.before});
      return {ok:true,command:{kind:"audit",args:{json:values.json??false,verify:values.verify??false,...(values.workspace?{workspace:values.workspace}:{}),...(values["data-dir"]?{dataDir:values["data-dir"]}:{}),...(query.limit?{limit:query.limit}:{}),...(query.before?{before:query.before}:{})}}};
    }catch{return {ok:false,message:"Use audit [--verify] [--json] [--limit 1..100] [--before <sequence>] [--workspace <dir>] [--data-dir <dir>]."};}
  }
  if (name === "doctor") {
    try {
      const { values } = parseArgs({ args: rest, options: { workspace: { type: "string" }, "data-dir": { type: "string" }, json: { type: "boolean", default: false } }, strict: true, allowPositionals: false });
      const parsed = InteractiveArgs.omit({ sessionId: true }).parse({ workspace: values.workspace, dataDir: values["data-dir"] });
      return { ok: true, command: { kind: "doctor", args: { ...(parsed.workspace ? { workspace: parsed.workspace } : {}), ...(parsed.dataDir ? { dataDir: parsed.dataDir } : {}), json: values.json ?? false } } };
    } catch { return { ok: false, message: "Use doctor [--json] [--workspace <dir>] [--data-dir <dir>]." }; }
  }
  if (name === "acp") {
    try {
      const { values } = parseArgs({ args: rest, options: { workspace: { type: "string" }, "data-dir": { type: "string" } }, strict: true, allowPositionals: false });
      const parsed = InteractiveArgs.omit({ sessionId: true }).parse({ workspace: values.workspace, dataDir: values["data-dir"] });
      return { ok: true, command: { kind: "acp", args: { ...(parsed.workspace ? { workspace: parsed.workspace } : {}), ...(parsed.dataDir ? { dataDir: parsed.dataDir } : {}) } } };
    } catch { return { ok: false, message: "Invalid ACP arguments. Use acp [--workspace <dir>] [--data-dir <dir>]." }; }
  }
  if (name === "hook-run") { try { return { ok: true, command: { kind: "hook-run", args: parseGitHookArgs(rest) } }; } catch (error) { return { ok: false, message: error instanceof Error ? error.message : "Invalid Git hook arguments." }; } }
  if (name === "review") { try { return { ok:true, command:{kind:"review",args:parseReviewArgs(rest)} }; } catch(error) { return {ok:false,message:error instanceof Error?error.message:"Invalid review arguments."}; } }
  if (name === "run") { try { return { ok: true, command: { kind: "run", args: parseRunArgs(rest) } }; } catch (error) { return { ok: false, message: error instanceof Error ? error.message : "Invalid run arguments." }; } }
  if (name === "data") return parseData(rest);
  if (name === "dogfood") return parseDogfood(rest);
  if (name === "chat" || name === "attach") return parseInteractive(name, rest);
  if (name !== "serve") return { ok: false, message: `Unknown command: ${name}` };

  let values: Record<string, unknown>;
  try {
    ({ values } = parseArgs({
      args: [...rest],
      options: {
        hostname: { type: "string" },
        port: { type: "string" },
        "data-dir": { type: "string" },
        workspace: { type: "string" },
        handshake: { type: "boolean" },
        service: { type: "boolean" },
        "diagnostics-only": { type: "boolean" },
        "log-level": { type: "string" },
        "token-fd": { type: "string" },
        "run-config": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  const parsed = ServeArgs.safeParse({
    runConfig: values["run-config"],
    hostname: values.hostname,
    port: values.port,
    dataDir: values["data-dir"],
    workspace: values.workspace,
    handshake: values.handshake,
    ...(values["diagnostics-only"] ? { diagnosticsOnly: true } : {}),
        ...(values.service ? { service: true } : {}),
    logLevel: values["log-level"],
    ...(values["token-fd"] !== undefined ? { tokenFd: values["token-fd"] } : {}),
  });
  if (!parsed.success) return { ok: false, message: parsed.error.issues.map((issue) => `--${String(issue.path[0])}: ${issue.message}`).join("; ") };
  return { ok: true, command: { kind: "serve", args: parsed.data } };
}

function parseInteractive(kind: "chat" | "attach", rest: readonly string[]): { ok: true; command: Command } | { ok: false; message: string } {
  try {
    const { values } = parseArgs({ args: [...rest], options: { workspace: { type: "string" }, "data-dir": { type: "string" }, session: { type: "string" },ssh:{type:"string"},"remote-core":{type:"string"},"remote-data-dir":{type:"string"},"ssh-config":{type:"string"} }, strict: true, allowPositionals: false });
    const parsed = InteractiveArgs.safeParse({ssh:values.ssh,remoteCore:values["remote-core"],remoteDataDir:values["remote-data-dir"],sshConfig:values["ssh-config"], workspace: values.workspace, dataDir: values["data-dir"], sessionId: values.session });
    if (!parsed.success) return { ok: false, message: "Invalid chat or attachment arguments: " + parsed.error.issues.map((issue) => issue.path.join(".") + " " + issue.message).join("; ") };
    if(parsed.data.ssh||parsed.data.remoteCore||parsed.data.remoteDataDir||parsed.data.sshConfig){const remote=RemoteTarget.safeParse({host:parsed.data.ssh,workspace:parsed.data.workspace,core:parsed.data.remoteCore,...(parsed.data.remoteDataDir?{dataDir:parsed.data.remoteDataDir}:{}),...(parsed.data.sshConfig?{sshConfig:parsed.data.sshConfig}:{})});if(!remote.success)return {ok:false,message:"SSH attachment requires --ssh, an absolute --workspace and --remote-core, with optional remote data/config paths."};}
    if (kind === "attach" && !parsed.data.sessionId) return { ok: false, message: "attach requires --session <id>." };
    return { ok: true, command: { kind, args: parsed.data } };
  } catch (error) { return { ok: false, message: error instanceof Error ? error.message : "Invalid interactive arguments." }; }
}

function parseDogfood(rest: readonly string[]): { ok: true; command: Command } | { ok: false; message: string } {
  let values: Record<string, unknown>;
  try {
    ({ values } = parseArgs({ args: [...rest], options: { "data-dir": { type: "string" }, json: { type: "boolean" } }, strict: true, allowPositionals: false }));
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  const parsed = DogfoodArgs.safeParse({ dataDir: values["data-dir"], json: values.json });
  if (!parsed.success) return { ok: false, message: parsed.error.issues.map((issue) => `--${String(issue.path[0])}: ${issue.message}`).join("; ") };
  return { ok: true, command: { kind: "dogfood", args: parsed.data } };
}
