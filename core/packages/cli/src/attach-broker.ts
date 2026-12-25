import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import path from "node:path";
import { RunFile, TOKEN_PATTERN } from "@mermaide/protocol";
import { z } from "zod";
import { verifyWindowsPrivatePath, windowsPrivacy } from "../../storage/src/windows-privacy.ts";

export interface AttachBroker { readonly directory: string; readonly socketPath: string; close(): Promise<void> }
const MAX_FRAME = 4096, TIMEOUT = 2000;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const Request = z.object({ nonce: z.string().regex(/^[a-f0-9]{32}$/), run: RunFile }).strict();
const Reply = Request.extend({ token: z.string().regex(TOKEN_PATTERN) }).strict();
function supported(): void { if (process.platform !== "win32" && process.getuid === undefined) throw new Error("Private Core attachment is unavailable on this platform."); }
export function attachLocation(input: { dataDir: string; workspaceHash: string }): { directory: string; socketPath: string } {
  supported();
  if (!/^[a-f0-9]{32}$/.test(input.workspaceHash)) throw new Error("Invalid workspace identity for attachment.");
  const dataDir = realpathSync.native(path.resolve(input.dataDir));
  const name = digest(dataDir + "\0" + input.workspaceHash).slice(0, 32);
  if (process.platform === "win32") {
    verifyWindowsPrivatePath(input.dataDir, true);
    return { directory: dataDir, socketPath: "\\\\.\\pipe\\mermaide-attach-" + name };
  }
  const directory = path.join(realpathSync("/tmp"), "mermaide-attach-" + process.getuid!());
  const socketPath = path.join(directory, name + ".sock");
  if (Buffer.byteLength(socketPath) >= 104) throw new Error("The private attachment socket path exceeds the platform limit.");
  return { directory, socketPath };
}
function privateObject(file: string, kind: "directory" | "socket"): void {
  const info = lstatSync(file);
  if (info.isSymbolicLink() || (kind === "directory" ? !info.isDirectory() : !info.isSocket())) throw new Error("Unsafe attachment " + kind + ": links and other file types are refused.");
  if (info.uid !== process.getuid!() || (info.mode & 0o077) !== 0) throw new Error("The attachment " + kind + " must be private to the current user.");
}
function sameRun(a: RunFile, b: RunFile): boolean {
  return a.owner === b.owner && a.pid === b.pid && a.port === b.port && a.workspace === b.workspace && a.workspaceHash === b.workspaceHash && a.startedAt === b.startedAt && a.protocol === b.protocol && a.version === b.version && a.tokenSha256 === b.tokenSha256;
}
function socketListening(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    const finish = (live: boolean) => { socket.destroy(); resolve(live); };
    socket.once("connect", () => finish(true));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(!["ENOENT", "ECONNREFUSED"].includes(error.code ?? "")));
    socket.setTimeout(TIMEOUT, () => finish(true));
  });
}
export async function startAttachBroker(input: { dataDir: string; run: RunFile; token: string; signal?: AbortSignal }): Promise<AttachBroker> {
  const run = RunFile.parse(input.run);
  if (!TOKEN_PATTERN.test(input.token) || digest(input.token) !== run.tokenSha256) throw new Error("The attachment credential does not match its launch hash.");
  input.signal?.throwIfAborted();
  const location = attachLocation({ dataDir: input.dataDir, workspaceHash: run.workspaceHash });
  if (process.platform === "win32") {
    if (run.pid !== process.pid) throw new Error("The private Windows broker must belong to its advertised Core PID.");
    const native = windowsPrivacy();
    // The native peer accepts only a lowercase nonce and the exact canonical launch frame.
    const launch = JSON.stringify(run);
    const handle = native.startBroker(location.socketPath, '","run":' + launch + '}\n', '","run":' + launch + ',"token":' + JSON.stringify(input.token) + '}\n');
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true; input.signal?.removeEventListener("abort", onAbort); native.closeBroker(handle);
    };
    const onAbort = () => { void close(); };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    if (input.signal?.aborted) { await close(); input.signal.throwIfAborted(); }
    return { ...location, close };
  }
  try { mkdirSync(location.directory, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  privateObject(location.directory, "directory");
  try {
    privateObject(location.socketPath, "socket");
    if (await socketListening(location.socketPath)) throw new Error("A live attachment broker already owns this endpoint.");
    // The caller already owns the workspace lock. Only an owned, non-listening socket is stale.
    unlinkSync(location.socketPath);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  input.signal?.throwIfAborted();
  const clients = new Set<Socket>();
  const server = createServer((socket) => {
    if (clients.size >= 16) { socket.destroy(); return; }
    clients.add(socket); let bytes = 0, frame = Buffer.alloc(0), answered = false;
    socket.setTimeout(TIMEOUT, () => socket.destroy());
    socket.on("error", () => undefined); socket.once("close", () => clients.delete(socket));
    socket.on("data", (chunk: Buffer) => {
      if (answered) { socket.destroy(); return; }
      bytes += chunk.length;
      if (bytes > MAX_FRAME) { socket.destroy(); return; }
      frame = Buffer.concat([frame, chunk]);
      const newline = frame.indexOf(10); if (newline < 0) return;
      answered = true;
      try {
        if (frame.subarray(newline + 1).length) throw new Error("Multiple frames are unsupported.");
        const parsed = Request.parse(JSON.parse(frame.subarray(0, newline).toString("utf8")));
        if (!sameRun(parsed.run, run)) throw new Error("Launch identity mismatch.");
        const response = JSON.stringify({ nonce: parsed.nonce, run, token: input.token }) + "\n";
        if (Buffer.byteLength(response) > MAX_FRAME) throw new Error("Credential response exceeds its limit.");
        socket.end(response);
      } catch { socket.end('{"error":"Attachment launch identity mismatch or invalid request."}\n'); }
    });
  });
  let started = false;
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(location.socketPath, () => { server.removeListener("error", reject); resolve(); }); });
    started = true; chmodSync(location.socketPath, 0o600); privateObject(location.socketPath, "socket");
  } catch (error) { if (started) server.close(); throw error; }
  const bound = lstatSync(location.socketPath);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>((resolve) => {
    input.signal?.removeEventListener("abort", onAbort);
    for (const client of clients) client.destroy();
    server.close(() => {
      try { const current = lstatSync(location.socketPath); if (current.ino === bound.ino && current.dev === bound.dev && current.isSocket()) unlinkSync(location.socketPath); } catch {}
      resolve();
    });
  });
  const onAbort = () => { void close(); };
  input.signal?.addEventListener("abort", onAbort, { once: true });
  if (input.signal?.aborted) { await close(); input.signal.throwIfAborted(); }
  return { ...location, close };
}
export async function requestAttachCredentials(input: { dataDir: string; run: RunFile; signal?: AbortSignal }): Promise<{ token: string; run: RunFile }> {
  input.signal?.throwIfAborted();
  const run = RunFile.parse(input.run), location = attachLocation({ dataDir: input.dataDir, workspaceHash: run.workspaceHash });
  if (process.platform === "win32") {
    if (!Number.isSafeInteger(run.pid) || run.pid <= 0 || run.pid > 0xffffffff) throw new Error("Invalid Windows Core launch PID.");
    const nonce = randomBytes(16).toString("hex");
    const request = JSON.stringify({ nonce, run }) + "\n";
    if (Buffer.byteLength(request) > MAX_FRAME) throw new Error("The attachment identity exceeds its frame limit.");
    const native = windowsPrivacy();
    const cancellation = native.createCancellation();
    const reply = await new Promise<string>((resolve, reject) => {
      let done = false;
      const finish = (error?: Error, value?: string) => {
        if (done) return;
        done = true; clearTimeout(timer); input.signal?.removeEventListener("abort", onAbort);
        if (error) { native.cancel(cancellation); reject(error); }
        else resolve(value!);
      };
      const onAbort = () => finish(new Error("Attachment cancelled."));
      const timer = setTimeout(() => finish(new Error("Private attachment handshake timed out.")), TIMEOUT);
      input.signal?.addEventListener("abort", onAbort, { once: true });
      if (input.signal?.aborted) { onAbort(); return; }
      try { native.request(location.socketPath, run.pid, request, cancellation).then(value => finish(undefined, value), error => finish(error)); }
      catch (error) { finish(error instanceof Error ? error : new Error("Private Windows attachment could not start.")); }
    });
    input.signal?.throwIfAborted();
    if (Buffer.byteLength(reply) > MAX_FRAME || !reply.endsWith("\n") || reply.indexOf("\n") !== reply.length - 1) throw new Error("Private attachment response exceeds its limit or has invalid framing.");
    try {
      const parsed = Reply.parse(JSON.parse(reply));
      if (parsed.nonce !== nonce || !sameRun(parsed.run, run) || !timingSafeEqual(Buffer.from(digest(parsed.token), "hex"), Buffer.from(run.tokenSha256, "hex"))) throw new Error();
      verifyWindowsPrivatePath(input.dataDir, true);
      return { token: parsed.token, run: parsed.run };
    } catch { throw new Error("Private attachment credential or launch identity mismatch."); }
  }
  privateObject(location.directory, "directory"); privateObject(location.socketPath, "socket");
  const before = lstatSync(location.socketPath), nonce = randomBytes(16).toString("hex");
  const request = JSON.stringify({ nonce, run }) + "\n";
  if (Buffer.byteLength(request) > MAX_FRAME) throw new Error("The attachment identity exceeds its frame limit.");
  return new Promise((resolve, reject) => {
    const socket = createConnection(location.socketPath); let frame = Buffer.alloc(0), done = false;
    const finish = (error?: Error, result?: { token: string; run: RunFile }) => {
      if (done) return; done = true; input.signal?.removeEventListener("abort", onAbort); socket.destroy();
      if (error) reject(error); else resolve(result!);
    };
    const onAbort = () => finish(new Error("Attachment cancelled."));
    input.signal?.addEventListener("abort", onAbort, { once: true });
    if (input.signal?.aborted) { onAbort(); return; }
    socket.setTimeout(TIMEOUT, () => finish(new Error("Private attachment handshake timed out.")));
    socket.once("connect", () => {
      try { privateObject(location.directory, "directory"); privateObject(location.socketPath, "socket"); const after = lstatSync(location.socketPath); if (after.ino !== before.ino || after.dev !== before.dev) throw new Error("The attachment endpoint changed."); socket.write(request); } catch { finish(new Error("The private attachment endpoint changed.")); }
    });
    socket.on("data", (chunk: Buffer) => {
      if (done) return;
      if (frame.length + chunk.length > MAX_FRAME) { finish(new Error("Private attachment response exceeds its limit.")); return; }
      frame = Buffer.concat([frame, chunk]); const newline = frame.indexOf(10); if (newline < 0) return;
      try {
        const reply = Reply.parse(JSON.parse(frame.subarray(0, newline).toString("utf8")));
        if (reply.nonce !== nonce || !sameRun(reply.run, run) || !timingSafeEqual(Buffer.from(digest(reply.token), "hex"), Buffer.from(run.tokenSha256, "hex"))) throw new Error("Credential launch identity/hash mismatch.");
        finish(undefined, { token: reply.token, run: reply.run });
      } catch { finish(new Error("Private attachment credential or launch identity mismatch.")); }
    });
    socket.once("error", () => finish(new Error("The private attachment broker is unavailable.")));
    socket.once("end", () => { if (!done) finish(new Error("The private attachment broker returned no valid credential.")); });
    socket.once("close", () => { if (!done) finish(new Error("The private attachment broker disconnected.")); });
  });
}
