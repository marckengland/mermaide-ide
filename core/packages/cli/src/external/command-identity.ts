import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, open, realpath } from "node:fs/promises";
import { basename, delimiter, resolve } from "node:path";
import { windowsPrivacy } from "../../../storage/src/windows-privacy.ts";

async function fileIdentity(path: string, staged?: string): Promise<unknown> {
  let canonical: string;
  try { canonical = await realpath(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { missing: path }; throw new Error("External command identity cannot be inspected."); }
  const file = await open(staged ?? canonical, "r");
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size > 536_870_912) throw new Error("External command identity exceeds inspection bounds.");
    const hash = createHash("sha256"); let bytes = 0;
    for await (const chunk of file.createReadStream({ autoClose: false })) { bytes += chunk.length; if (bytes > 536_870_912) throw new Error("External command identity exceeds inspection bounds."); hash.update(chunk); }
    const after = await file.stat();
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || bytes !== before.size) throw new Error("External command changed during inspection.");
    return { path: canonical, sha256: hash.digest("hex") };
  } finally { await file.close(); }
}

function offlineDigest(): string {
  const pin = windowsPrivacy().offlineNodeSha256;
  if (process.arch !== "x64" || typeof pin !== "string" || !/^[0-9a-f]{64}$/.test(pin))
    throw new Error("The verified offline Windows ACP runtime is unavailable.");
  return pin;
}

/** Bind the permitted Core executable, actual offline interpreter and staged peer to consent. */
export async function stagedNodeIdentity(command: string, script: string, stagedNode: string, stagedScript: string): Promise<string> {
  const runtime = await fileIdentity(stagedNode);
  const offline = offlineDigest();
  if (!runtime || typeof runtime !== "object" || !("sha256" in runtime) || runtime.sha256 !== offline)
    throw new Error("The staged offline Windows ACP runtime changed.");
  const program = await fileIdentity(command), entry = await fileIdentity(script, stagedScript);
  return createHash("sha256").update(JSON.stringify({ program, entry, offline })).digest("hex");
}

/** Seal executable bytes and an explicit interpreter entry script, without reading arbitrary config arguments. */
export async function commandIdentity(command: string, args: readonly string[], cwd: string): Promise<string> {
  let executable = resolve(cwd, command);
  if (!command.includes("/") && !command.includes("\\")) {
    let found = false;
    for (const folder of (process.env.PATH ?? "").split(delimiter)) {
      const candidate = resolve(cwd, folder, command);
      try { await access(candidate, constants.X_OK); executable = candidate; found = true; break; } catch { /* Match PATH lookup without launching anything. */ }
    }
    if (!found) executable = resolve(cwd, command);
  }
  const program = await fileIdentity(executable);
  const executableName = basename(await realpath(executable).catch(() => executable));
  const interpreter = /^(?:node(?:\d+)?|python(?:\d+(?:\.\d+)*)?|sh|bash|zsh)(?:\.exe)?$/i.test(executableName);
  const inline = args.some(arg => ["-e", "--eval", "-p", "--print", "-c", "-m"].includes(arg));
  const script = interpreter && !inline ? args.find(arg => !arg.startsWith("-")) : undefined;
  const entry = script ? await fileIdentity(resolve(cwd, script)) : null;
  const offline = process.platform === "win32" && command.toLowerCase() === process.execPath.toLowerCase() &&
    args.length === 1 && script && /\.mjs$/i.test(script) ? offlineDigest() : undefined;
  return createHash("sha256").update(JSON.stringify({ program, entry, offline })).digest("hex");
}
