import { constants, closeSync, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { createAcpAgent, MemorySessions, SessionBinding, ndJsonStream, type SessionPersistence } from "@mermaide/acp";
import { SessionId } from "@mermaide/protocol";
import { connectCore, type CoreLaunch, type ConnectedCore } from "./connect.ts";
import { terminalEvents } from "./terminal-events.ts";
import { ensureWindowsPrivateDirectory, verifyExistingWindowsPrivateFile, verifyWindowsPrivatePath } from "../../storage/src/windows-privacy.ts";

/** One file per ACP identity avoids lost updates between independent client launches. */
export function acpSessions(dataDir: string, workspaceHash: string): SessionPersistence {
  if (!/^[a-f0-9]{32}$/.test(workspaceHash)) throw new Error("Invalid ACP workspace identity.");
  const directory = join(dataDir, "acp", workspaceHash);
  if (process.platform === "win32") ensureWindowsPrivateDirectory(directory);
  else mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (realpathSync(directory) !== directory) throw new Error("ACP session storage refuses symlinked directories.");
  const info = lstatSync(directory);
  if (!info.isDirectory() || process.platform !== "win32" && ((info.mode & 0o077) !== 0 || process.getuid && info.uid !== process.getuid())) throw new Error("ACP session storage must be private to the current user.");
  const file = (id: string) => join(directory, SessionId.parse(id) + ".json");
  return {
    read(id) {
      let fd: number;
      try { fd = openSync(file(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
      try {
        const stat = fstatSync(fd);
        if (process.platform === "win32") {
          verifyWindowsPrivatePath(file(id), false);
          const named = lstatSync(file(id));
          if (named.ino !== stat.ino || named.dev !== stat.dev) throw new Error("ACP session binding changed.");
        }
        if (!stat.isFile() || stat.size > 16_384 || process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || process.getuid && stat.uid !== process.getuid())) throw new Error("Unsafe ACP session binding.");
        const binding = SessionBinding.parse(JSON.parse(readFileSync(fd, "utf8")));
        if (binding.id !== id) throw new Error("ACP session binding identity mismatch.");
        return binding;
      } finally { closeSync(fd); }
    },
    list() { return readdirSync(directory).filter((name) => /^ses_[0-9a-z]{26}\.json$/.test(name)).flatMap((name) => { const binding = this.read(name.slice(0, -5)); return binding ? [binding] : []; }); },
    write(binding) {
      const target = file(binding.id), temporary = target + "." + process.pid + ".tmp";
      if (process.platform === "win32") { verifyWindowsPrivatePath(directory, true); verifyExistingWindowsPrivateFile(target); }
      const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        if (process.platform === "win32") verifyWindowsPrivatePath(temporary, false);
        writeFileSync(fd, JSON.stringify(SessionBinding.parse(binding)));
      } finally { closeSync(fd); }
      renameSync(temporary, target);
    },
  };
}

export async function runAcp(options: { workspace: string; dataDir: string; launch: CoreLaunch; version: string }): Promise<number> {
  let core: ConnectedCore | undefined, adapter: ReturnType<typeof createAcpAgent> | undefined;
  let connection: ReturnType<ReturnType<typeof createAcpAgent>["app"]["connect"]> | undefined;
  const lifecycle = new AbortController(), events = new AbortController();
  const stop = () => { if (connection) connection.close(); else lifecycle.abort(); };
  process.once("SIGTERM", stop); process.once("SIGINT", stop);
  // EOF while Core is starting must also stop an owned child.
  process.stdin.once("end", stop);
  let eventTask: Promise<void> | undefined;
  try {
    core = await connectCore({ workspace: options.workspace, dataDir: options.dataDir, startIfMissing: true, launch: options.launch, signal: lifecycle.signal });
    adapter = createAcpAgent({ core: core.client, cwd: core.run.workspace, version: options.version, requireTerminalEvent: true, sessions: new MemorySessions(acpSessions(realpathSync(options.dataDir), core.run.workspaceHash)) });
    let ready!: () => void, failed!: (error: unknown) => void;
    const connected = new Promise<void>((resolve, reject) => { ready = resolve; failed = reject; });
    eventTask = terminalEvents({ core, signal: events.signal, onEvent: (event) => adapter!.event(event), onConnected: ready, onId: () => undefined, onReset: () => adapter!.fail(new Error("Core event history changed; reload this ACP session.")) }).then(() => {
      if (!events.signal.aborted) { const error = new Error("Core event stream closed; reload this ACP session."); failed(error); adapter!.fail(error); }
    }).catch((error: unknown) => { if (!events.signal.aborted) { failed(error); adapter!.fail(new Error("Core event stream failed; reload this ACP session.")); } });
    await connected;
    connection = adapter.app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
    await connection.closed;
    return 0;
  } catch (error) {
    if (!lifecycle.signal.aborted) process.stderr.write((error instanceof Error ? error.message : "ACP adapter failed.") + "\n");
    return lifecycle.signal.aborted ? 0 : 1;
  } finally {
    connection?.close();
    // Abort owned turns before closing the authenticated Core client.
    await adapter?.close().catch(() => undefined);
    events.abort(); await eventTask; await core?.close(); lifecycle.abort();
    process.removeListener("SIGTERM", stop); process.removeListener("SIGINT", stop); process.stdin.removeListener("end", stop);
  }
}
