import { randomBytes } from "node:crypto";
import { parseCommand, USAGE } from "./args.ts";
import { readCoreToken } from "./token.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { claimWorkspace, defaultConfigDir, defaultDataDir } from "./runfile.ts";
import { windowsStartupAclTiming } from "../../storage/src/windows-privacy.ts";
// The rest of the Core (serve.ts, telemetry) is imported where it's used, not here: `serve`
// claims the workspace before loading it (task 1.6).

/**
 * Where the catalog lives: next to the bundled Core (build/scripts/bundle-core.mjs copies
 * catalog.json, presets.json, and catalog-keys/ there), or in the repository when running from source.
 */
function catalogPaths() {
  const here = dirname(fileURLToPath(import.meta.url));
  const repo = join(here, "..", "..", "..", "..");
  const bundled = [join(here, "catalog.json"), join(repo, "catalog", "dist", "catalog.json")].find((path) => existsSync(path));
  const presetsPath = [join(here, "presets.json"), join(repo, "catalog", "dist", "presets.json")].find((path) => existsSync(path));
  const keysDir = [join(here, "catalog-keys"), join(repo, "catalog", "keys")].find((path) => existsSync(path));
  const trustedKeys = keysDir ? readdirSync(keysDir).filter((name) => name.endsWith(".pub.pem")).map((name) => readFileSync(join(keysDir, name), "utf8")) : [];
  return {
    bundledPath: bundled,
    presetsPath,
    trustedKeys,
    // No Mermaide feed domain yet; set this to use a (self-hosted) feed.
    feedUrl: process.env.MERMAIDE_CATALOG_FEED_URL ?? "",
    userPath: process.env.MERMAIDE_MODELS_FILE ?? join(homedir(), ".mermaide", "models.yaml"),
  };
}

declare const MERMAIDE_VERSION: string | undefined;
const version = typeof MERMAIDE_VERSION === "string" ? MERMAIDE_VERSION : "0.0.0-dev";

/** Exit codes: 0 ok, 1 unexpected error, 2 usage or token error, 3 another Core owns the workspace. */
async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseCommand(argv);
  if (!parsed.ok) {
    if (argv[0] === "run") {
      if (argv.includes("--json")) process.stdout.write(JSON.stringify({ version: 1, outcome: "error", exitCode: 3, cost: { usd: null, complete: false }, problem: parsed.message }) + "\n");
      else process.stderr.write(parsed.message + "\n");
      return 3;
    }
    process.stderr.write(`${parsed.message}\n\n${USAGE}`);
    return 2;
  }
  const { command } = parsed;
  switch (command.kind) {
    case "pack":
    case "publish": { const { runPackageCommand } = await import("./packages/command.ts"); return runPackageCommand(command.args,{cwd:process.cwd(),dataDir:process.env.MERMAIDE_CORE_DATA_DIR??defaultDataDir()}); }
    case "audit":{const {runAudit}=await import("./audit/command.ts");return runAudit(command.args,{workspace:process.cwd(),dataDir:process.env.MERMAIDE_CORE_DATA_DIR??defaultDataDir(),entry:fileURLToPath(import.meta.url)});}
    case "surfaces": { process.umask(0o077); const { runSurfaces } = await import("./surfaces/command.ts"); return runSurfaces(command.args); }
    case "remote-attach": {process.umask(0o077);const {runRemoteAttach}=await import("./remote/bootstrap.ts");return runRemoteAttach(command.args);}
    case "daemon": {
      if (command.args.action === "run") {
        const { readInstallation, serviceStopped } = await import("./daemon/service.ts");
        const plan = readInstallation({ workspace: command.args.workspace ?? process.cwd(), dataDir: command.args.dataDir ?? defaultDataDir() });
        if (!plan || serviceStopped(plan)) return 0;
        return main(["serve", "--service", "--workspace", command.args.workspace ?? process.cwd(), "--data-dir", command.args.dataDir ?? process.env.MERMAIDE_CORE_DATA_DIR ?? defaultDataDir()]);
      }
      process.umask(0o077);
      const { runDaemonCommand } = await import("./daemon/command.ts");
      return runDaemonCommand(command.args, { entry: [fileURLToPath(import.meta.url)], node: process.execPath });
    }
    case "monitors": {
      const {runMonitors}=await import("./monitors/command.ts");
      return runMonitors(command.args,{workspace:process.cwd(),dataDir:process.env.MERMAIDE_CORE_DATA_DIR??defaultDataDir()});
    }
    case "jobs": {
      const {runJobs} = await import("./jobs.ts");
      return runJobs(command.args,{workspace:process.cwd(),dataDir:process.env.MERMAIDE_CORE_DATA_DIR ?? defaultDataDir()});
    }
    case "doctor": {
      const { runDoctor } = await import("./doctor/command.ts");
      return runDoctor(command.args, { workspace: process.cwd(), dataDir: process.env.MERMAIDE_CORE_DATA_DIR ?? defaultDataDir(), entry: fileURLToPath(import.meta.url) });
    }
    case "help":
      process.stdout.write(USAGE);
      return 0;
    case "version":
      process.stdout.write(`${version}\n`);
      return 0;
    case "acp": {
      process.umask(0o077);
      const { runAcp } = await import("./acp.ts");
      return runAcp({ workspace: command.args.workspace ?? process.cwd(), dataDir: command.args.dataDir ?? process.env.MERMAIDE_CORE_DATA_DIR ?? defaultDataDir(), version, launch: { executable: process.execPath, args: [fileURLToPath(import.meta.url)] } });
    }
    case "chat":
    case "attach": {
      if (!process.stdin.isTTY || !process.stdout.isTTY) { process.stderr.write("Interactive chat requires a terminal. Use mermaide help for available commands.\n"); return 2; }
      process.umask(0o077);
      const { runInteractive } = await import("./interactive.ts");
      return runInteractive({ mode: command.kind,...(command.args.ssh?{remote:{host:command.args.ssh,workspace:command.args.workspace!,core:command.args.remoteCore!,...(command.args.remoteDataDir?{dataDir:command.args.remoteDataDir}:{}),...(command.args.sshConfig?{sshConfig:command.args.sshConfig}:{})}}:{}), workspace: command.args.workspace ?? process.cwd(), dataDir: command.args.dataDir ?? process.env.MERMAIDE_CORE_DATA_DIR ?? defaultDataDir(), ...(command.args.sessionId ? { sessionId: command.args.sessionId } : {}), launch: { executable: process.execPath, args: [fileURLToPath(import.meta.url)] } });
    }
    case "run": {
      process.umask(0o077);
      const { runCommand } = await import("./run/command.ts");
      return runCommand(command.args, { workspace: process.cwd(), dataDir: process.env.MERMAIDE_CORE_DATA_DIR ?? defaultDataDir(), entry: fileURLToPath(import.meta.url) });
    }
    case "hook-run": {
      const { runGitHook } = await import("./git-workflow/hook-command.ts");
      return runGitHook(command.args, { workspace: process.cwd(), dataDir: process.env.MERMAIDE_CORE_DATA_DIR ?? defaultDataDir() });
    }
    case "review": {
      const { runReviewCommand } = await import("./code-review/command.ts");
      return runReviewCommand(command.args,{workspace:process.cwd(),dataDir:process.env.MERMAIDE_CORE_DATA_DIR??defaultDataDir(),entry:fileURLToPath(import.meta.url)});
    }
    case "data": {
      process.umask(0o077);
      const { runDataCommand } = await import("./data.ts");
      return runDataCommand(command.args);
    }
    case "dogfood": {
      // The local half of the dogfood gate (task 3.10). Read-only: nothing is created or sent.
      const dataDir = command.args.dataDir ?? process.env.MERMAIDE_CORE_DATA_DIR ?? defaultDataDir();
      const { DEFAULT_GATE_BUDGETS, evaluateGate, formatGateReport, readDogfoodData, summarizeSessions } = await import("@mermaide/telemetry");
      const now = Date.now();
      const data = readDogfoodData(dataDir, now - 3 * DEFAULT_GATE_BUDGETS.days * 24 * 60 * 60_000);
      const report = evaluateGate({ sessions: summarizeSessions(data), samples: data.samples, nowMs: now });
      process.stdout.write(command.args.json ? `${JSON.stringify({ ...report, dataDir }, null, 2)}\n` : `Record: ${dataDir}\n\n${formatGateReport(report)}`);
      return 0;
    }
    case "serve": {
      // Everything the Core creates (databases, run files, logs) is private to the user.
      process.umask(0o077);
      // Read the token once and drop it from the environment, so tools and hooks the Core
      // starts later never inherit it.
      let token: string;
      try { token = command.args.service ? randomBytes(32).toString("base64url") : await readCoreToken({ env: process.env, ...(command.args.tokenFd !== undefined ? { fd: command.args.tokenFd } : {}) });
        delete process.env.MERMAIDE_CORE_TOKEN; }
      catch (error) { process.stderr.write(`${error instanceof Error ? error.message : "Core credential input failed."}\n`); return 2; }
      // Claim the workspace before loading the rest of the Core. Loading it takes as long as a
      // whole start, and several times that on a busy machine, so a second Core for the
      // workspace would otherwise take that long to refuse, and would run the Core's module code
      // for nothing. With the lock first, it exits 3 after loading only runfile.ts.
      const dataDir = command.args.dataDir ?? defaultDataDir();
      const startupTrace = windowsStartupAclTiming(), claimStarted = startupTrace ? performance.now() : 0;
      let claimed = claimWorkspace({ workspace: command.args.workspace ?? process.cwd(), dataDir });
      if (!claimed.ok && claimed.error.kind === "recovery_required" && !command.args.diagnosticsOnly) {
        const { recoverDataRestore, DataMaintenanceBusyError } = await import("@mermaide/storage");
        try { await recoverDataRestore({ dataDir, configDir: process.env.MERMAIDE_CONFIG_DIR || defaultConfigDir() }); }
        catch (error) { process.stderr.write(`Interrupted data restore could not be recovered: ${error instanceof Error ? error.message : "Recovery failed"}\n`); return error instanceof DataMaintenanceBusyError ? 75 : 2; }
        claimed = claimWorkspace({ workspace: command.args.workspace ?? process.cwd(), dataDir });
      }
      if (!claimed.ok) {
        process.stderr.write(`${claimed.error.message}\n`);
        return claimed.error.kind === "already_running" ? 3 : 2;
      }
      const claimFinished = startupTrace ? performance.now() : 0;
      const runConfig = command.args.runConfig ? (await import("./run/config.ts")).readRunConfig(command.args.runConfig) : undefined;
      const { createLogger, serve } = await import("./serve.ts");
      const logger = createLogger(command.args.logLevel);
      const serveStarted = startupTrace ? performance.now() : 0;
      const started = await serve({
        ...(command.args.service ? { daemon: true } : {}),
        ...(command.args.diagnosticsOnly ? { diagnosticsOnly: true } : {}),
        ...(runConfig ? { runConfig } : {}),
        catalog: catalogPaths(),
        port: command.args.port,
        dataDir,
        configDir: process.env.MERMAIDE_CONFIG_DIR || defaultConfigDir(),
        workspace: claimed.claim,
        token,
        version,
        logger,
        processStartMs: performance.timeOrigin,
      });
      if (!started.ok) {
        process.stderr.write(`${started.error.message}\n`);
        return started.error.kind === "already_running" ? 3 : 2;
      }
      const { core } = started;
      logger.info({ port: core.handshake.port, runFile: core.runFile }, "listening");
      if (startupTrace) logger.info({ claimMs: claimFinished - claimStarted, moduleMs: serveStarted - claimFinished, serveMs: performance.now() - serveStarted, ...startupTrace }, "Windows startup ACL timings");
      // The handshake is the only thing ever written to stdout.
      if (command.args.handshake) process.stdout.write(`${JSON.stringify(core.handshake)}\n`);
      let stopping = false;
      const stop = (signal: string) => {
        if (stopping) return;
        stopping = true;
        logger.info({ signal }, "shutting down");
        void core.close().then(() => process.exit(0));
      };
      process.once("SIGINT", () => stop("SIGINT"));
      process.once("SIGTERM", () => stop("SIGTERM"));
      // The stop channel that works on every OS: with --handshake, the IDE holds the write end
      // of the Core's stdin and closes it to stop the Core. On Windows, `kill("SIGTERM")` is
      // TerminateProcess, so the handlers above never run there. It's an anonymous pipe only the
      // parent can close, so it adds no network surface, and a parent that dies closes it too.
      // Nothing is read from it: whatever arrives is discarded, and only EOF counts. The Core's
      // own children never inherit it (they get pipes of their own or none).
      if (command.args.handshake) {
        process.stdin.on("data", () => undefined);
        process.stdin.once("end", () => stop("stdin closed"));
        process.stdin.once("error", (error) => {
          logger.warn({ err: error }, "the stdin stop channel failed");
          stop("stdin error");
        });
      }
      // An uncaught error still ends the Core (the IDE restarts it), but first it's recorded as
      // this run's crash in dogfood.db (task 3.10). The record is written synchronously.
      const crash = (error: unknown) => {
        core.recordCrash(error);
        logger.fatal({ err: error }, "uncaught error; the Core is exiting");
        process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
        process.exit(1);
      };
      process.on("uncaughtException", crash);
      process.on("unhandledRejection", crash);
      return new Promise<number>(() => {});
    }
    default: {
      const _exhaustive: never = command;
      return 2;
    }
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    // Exit now: an open listener or timer must not keep a Core alive that never sent its handshake.
    process.exit(1);
  },
);
