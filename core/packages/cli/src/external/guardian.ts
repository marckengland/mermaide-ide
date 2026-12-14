import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Writable } from "node:stream";

// A trusted launcher watches Core's private stdin pipe. EOF kills its entire detached group,
// including the sandboxed agent, even if Core was killed before it could run cleanup.
const GUARDIAN = String.raw`
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
let agent, stopping = false;
function stop() {
  if (stopping) return; stopping = true;
  try { if (process.platform === 'win32') agent?.kill('SIGKILL'); else process.kill(-process.pid, 'SIGKILL'); } catch { try { agent?.kill('SIGKILL'); } catch {} }
  process.exit(1);
}
try {
  const target = JSON.parse(readFileSync(3, 'utf8'));
  agent = spawn(target.command, target.args, { cwd: target.cwd, env: target.env, stdio: ['pipe', 'pipe', 'pipe'], detached: false });
  process.stdin.on('end', stop); process.stdin.on('error', stop);
  process.stdout.on('error', stop); process.stderr.on('error', stop);
  agent.stdin.on('error', stop); agent.on('error', stop); agent.on('close', stop);
  process.stdin.pipe(agent.stdin); agent.stdout.pipe(process.stdout); agent.stderr.pipe(process.stderr);
} catch { stop(); }
`;
export function spawnOwnedAgent(target: { readonly command: string; readonly args: readonly string[]; readonly cwd: string; readonly env: Readonly<Record<string, string>> }, beforeStart?: (guardianPid: number) => void): ChildProcessWithoutNullStreams {
  // Configuration travels over a private pipe, never argv or logs (proxy settings may be sensitive).
  const child = spawn(process.execPath, ["--input-type=module", "-e", GUARDIAN], { cwd: target.cwd, env: {}, stdio: ["pipe", "pipe", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true }) as ChildProcessWithoutNullStreams;
  child.on("error", () => { /* Callers observe failure; startup errors must never be unhandled. */ });
  const startup = child.stdio[3] as Writable;
  startup.on("error", () => { child.stdin.destroy(); });
  child.stdin.on("error", () => { /* The ACP writer observes its stream failure. */ });
  try {
    if (!child.pid) throw new Error("External guardian could not start.");
    beforeStart?.(child.pid); // Durably record ownership before granting the start pipe.
    startup.end(JSON.stringify({ command: target.command, args: target.args, cwd: target.cwd, env: target.env }));
  } catch (error) { startup.destroy(); child.stdin.destroy(); child.kill("SIGKILL"); throw error; }
  return child;
}
