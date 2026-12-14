import { execFile } from "node:child_process";

const run = (command: string, args: readonly string[]) => new Promise<string>((resolve, reject) => execFile(command, [...args], { encoding: "utf8", timeout: 3000, maxBuffer: 2_097_152, windowsHide: true }, (error, stdout) => error && !stdout ? reject(error) : resolve(stdout)));

export function descendantPids(roots: readonly number[], rows: readonly { pid: number; parent: number }[]): Set<number> {
  const children = new Map<number, number[]>();
  for (const row of rows) { const siblings = children.get(row.parent) ?? []; siblings.push(row.pid); children.set(row.parent, siblings); }
  const selected = new Set(roots), queue = [...selected];
  for (let index = 0; index < queue.length; index++) for (const pid of children.get(queue[index]!) ?? []) if (!selected.has(pid)) { selected.add(pid); queue.push(pid); }
  return selected;
}
export function parseLsofPorts(text: string, selected: ReadonlySet<number>): number[] {
  const ports = new Set<number>(); let pid = 0;
  for (const line of text.split(/\r?\n/)) { if (/^p\d+$/.test(line)) pid = Number(line.slice(1)); else if (selected.has(pid) && line.startsWith("n")) { const port = Number(/:(\d+)$/.exec(line)?.[1]); if (port > 0 && port <= 65535) ports.add(port); } }
  return [...ports].sort((a, b) => a - b).slice(0, 1000);
}
/** Read listening sockets from the OS, including children of the shell PTY. Output text is never used as port evidence. */
export async function listeningPorts(pid: number): Promise<number[]> {
  try {
    if (process.platform === "win32") {
      const script = '$ErrorActionPreference="Stop"; @{processes=@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId);ports=@(Get-NetTCPConnection -State Listen | Select-Object OwningProcess,LocalPort)} | ConvertTo-Json -Depth 4 -Compress';
      const data = JSON.parse(await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script])) as { processes: { ProcessId: number; ParentProcessId: number }[]; ports: { OwningProcess: number; LocalPort: number }[] };
      const selected = descendantPids([pid], data.processes.map((row) => ({ pid: row.ProcessId, parent: row.ParentProcessId })));
      return [...new Set(data.ports.filter((row) => selected.has(row.OwningProcess) && row.LocalPort > 0 && row.LocalPort <= 65535).map((row) => row.LocalPort))].sort((a, b) => a - b).slice(0, 1000);
    }
    const rows = (await run("ps", ["-axo", "pid=,ppid="])).split("\n").flatMap((line) => { const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line); return match ? [{ pid: Number(match[1]), parent: Number(match[2]) }] : []; });
    const selected = descendantPids([pid], rows);
    try { return parseLsofPorts(await run("lsof", ["-nP", "-a", "-p", [...selected].join(","), "-iTCP", "-sTCP:LISTEN", "-Fpn"]), selected); }
    catch {
      if (process.platform !== "linux") return [];
      const ports = new Set<number>();
      for (const line of (await run("ss", ["-H", "-ltnp"])).split("\n")) {
        if (![...line.matchAll(/pid=(\d+)/g)].some((match) => selected.has(Number(match[1])))) continue;
        const address = line.trim().split(/\s+/)[3], port = Number(/:(\d+)$/.exec(address ?? "")?.[1]); if (port > 0 && port <= 65535) ports.add(port);
      }
      return [...ports].sort((a, b) => a - b).slice(0, 1000);
    }
  } catch { return []; }
}
