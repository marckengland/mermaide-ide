import { createServer, type Server } from "node:net";
import { WorktreeError, type ProjectPorts, type WorktreeRecord, type WorktreeSettings } from "./types.ts";

export const PORT_BLOCK_SIZE = 10;
export function validateSettings(value: WorktreeSettings): WorktreeSettings {
  if (!value || typeof value !== "object" || !Number.isInteger(value.concurrency) || value.concurrency < 1 || value.concurrency > 32 || !Number.isInteger(value.basePort) || value.basePort < 1024 || value.basePort > 65526) throw new WorktreeError("invalid_input", "Concurrency must be 1–32 and the base port 1024–65526.");
  return { concurrency: value.concurrency, basePort: value.basePort };
}
export function portOffsets(project: ProjectPorts): Readonly<Record<string, number>> {
  const result: Record<string, number> = Object.create(null) as Record<string, number>;
  const entries = Object.entries(project.ports ?? {});
  if (entries.length > 10) throw new WorktreeError("invalid_input", "A worktree port block supports at most ten named ports.");
  const base = project.devPort ?? (entries.length ? Math.min(...entries.map(([, port]) => port)) : 3000);
  if (!Number.isInteger(base) || base < 1 || base > 65535) throw new WorktreeError("invalid_input", "The project's dev port is invalid.");
  for (const [name, value] of entries) {
    const key = `MERMAIDE_PORT_${name.toUpperCase()}`;
    if (!/^[A-Za-z][A-Za-z0-9_]{0,49}$/.test(name) || key === "MERMAIDE_PORT_BASE" || Object.hasOwn(result, key)) throw new WorktreeError("invalid_input", "Project port names are invalid, reserved, or collide after normalization.");
    const offset = value - base;
    if (!Number.isInteger(value) || value > 65535 || offset < 0 || offset >= PORT_BLOCK_SIZE) throw new WorktreeError("invalid_input", "Named project ports must fit the dev server's ten-port block.");
    result[key] = offset;
  }
  return result;
}
async function bind(port: number, host: string): Promise<Server | null | "unsupported"> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (host === "::1" && ["EADDRNOTAVAIL", "EAFNOSUPPORT", "EPROTONOSUPPORT"].includes(error.code ?? "")) resolve("unsupported");
      else if (["EADDRINUSE", "EACCES"].includes(error.code ?? "")) resolve(null);
      else reject(new WorktreeError("unavailable", "Could not inspect local port availability."));
    });
    server.listen({ port, host, exclusive: true, ipv6Only: host === "::1" }, () => resolve(server));
  });
}
async function available(base: number): Promise<boolean> {
  const held: Server[] = [];
  try {
    for (let offset = 0; offset < PORT_BLOCK_SIZE; offset++) for (const host of ["127.0.0.1", "::1"]) {
      const server = await bind(base + offset, host);
      if (server === null) return false;
      if (server !== "unsupported") held.push(server);
    }
    return true;
  } finally { await Promise.all(held.map(server => new Promise<void>(resolve => server.close(() => resolve())))); }
}
export async function allocatePorts(settings: WorktreeSettings, records: readonly WorktreeRecord[], offsets: Readonly<Record<string, number>>): Promise<{ portBase: number; environment: Readonly<Record<string, string>> }> {
  const claims = records.flatMap(record => record.portBase === null ? [] : [record.portBase]);
  for (let index = 0; index < 1000; index++) {
    const candidate = settings.basePort + PORT_BLOCK_SIZE * index;
    if (candidate + PORT_BLOCK_SIZE > 65536) break;
    if (claims.some(base => candidate < base + PORT_BLOCK_SIZE && base < candidate + PORT_BLOCK_SIZE) || !(await available(candidate))) continue;
    return { portBase: candidate, environment: { PORT: String(candidate), MERMAIDE_PORT_BASE: String(candidate), ...Object.fromEntries(Object.entries(offsets).map(([key, offset]) => [key, String(candidate + offset)])) } };
  }
  throw new WorktreeError("unavailable", "No available worktree port block was found in the configured range.");
}
