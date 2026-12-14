/** OSV query contract: https://google.github.io/osv.dev/post-v1-query/ .
 * Malicious-package records use MAL-* IDs: https://osv.dev/list?ecosystem=Malicious .
 * The caller supplies the Core's opt-in egress client; this module never fetches directly.
 */
export interface RegistryPackage { readonly ecosystem: "npm" | "PyPI"; readonly name: string; readonly version: string }
export interface OsvQuery { readonly package: { readonly ecosystem: "npm" | "PyPI"; readonly name: string }; readonly version: string; readonly page_token?: string }
export type OsvPort = (query: OsvQuery, signal?: AbortSignal) => Promise<unknown>;
export async function checkRegistryPackage(package_: RegistryPackage, query: OsvPort, signal?: AbortSignal): Promise<{ readonly allowed: boolean; readonly reason: string; readonly maliciousIds: readonly string[] }> {
  const exactVersion = package_.ecosystem === "npm" ? /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/ : /^\d[0-9A-Za-z.!+_-]*$/;
  if (!["npm", "PyPI"].includes(package_.ecosystem) || !/^[A-Za-z0-9@][A-Za-z0-9@/_.-]{0,213}$/.test(package_.name) || !exactVersion.test(package_.version)) return { allowed: false, reason: "A registry launch requires an exact package and version for the malware check.", maliciousIds: [] };
  try {
    const maliciousIds = new Set<string>(), tokens = new Set<string>();
    let page: string | undefined;
    for (let count = 0; count < 100; count++) {
      if (signal?.aborted) throw new Error("Cancelled");
      const value = await query({ package: { name: package_.name, ecosystem: package_.ecosystem }, version: package_.version, ...(page ? { page_token: page } : {}) }, signal);
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid OSV response");
      const { vulns, next_page_token: next } = value as { vulns?: unknown; next_page_token?: unknown };
      if (vulns !== undefined && (!Array.isArray(vulns) || vulns.length > 10_000)) throw new Error("Invalid OSV vulnerabilities");
      for (const item of (vulns ?? []) as unknown[]) {
        if (typeof item !== "object" || item === null || !("id" in item) || typeof item.id !== "string" || item.id.length > 200) throw new Error("Invalid OSV finding");
        if (/^MAL-/.test(item.id)) maliciousIds.add(item.id);
      }
      if (signal?.aborted) throw new Error("Cancelled");
      if (next === undefined || next === "") {
        const ids = [...maliciousIds].sort();
        return ids.length ? { allowed: false, reason: `Known-malicious package blocked (${ids.join(", ")}).`, maliciousIds: ids } : { allowed: true, reason: "The exact package and version have no known-malicious OSV record.", maliciousIds: [] };
      }
      if (typeof next !== "string" || next.length > 4096 || tokens.has(next)) throw new Error("Invalid OSV pagination");
      tokens.add(next); page = next;
    }
    throw new Error("OSV page limit exceeded");
  } catch { return { allowed: false, reason: "The package malware check is unavailable; the unchecked package is not launched.", maliciousIds: [] }; }
}

/** Strictly recognize package-runner syntax: ambiguous flags, alternate indexes and unpinned identities fail closed. */
export async function checkRegistryLaunch(launch: { readonly command: string; readonly args: readonly string[] }, query: OsvPort, signal?: AbortSignal): ReturnType<typeof checkRegistryPackage> {
  if (!launch.command || /[$`%\r\n\0]/.test(launch.command)) return { allowed: false, reason: "Unresolved command identities cannot pass registry launch admission.", maliciousIds: [] };
  const runner = launch.command.replaceAll("\\", "/").split("/").at(-1)?.replace(/\.(cmd|exe)$/i, "").toLowerCase();
  const inlineShell = ["sh", "bash", "zsh", "dash", "ksh", "fish"].includes(runner ?? "") && launch.args.some((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
  if (runner === "env" || runner === "busybox" || inlineShell || ["cmd", "powershell", "pwsh"].includes(runner ?? "")) return { allowed: false, reason: "Shell and environment wrappers require a direct command with an exact registry identity.", maliciousIds: [] };
  if (!["npx", "npm", "pipx", "uvx", "uv"].includes(runner ?? "")) return { allowed: true, reason: "Direct commands require exact configuration-source admission.", maliciousIds: [] };
  const args = [...launch.args];
  const reject = () => ({ allowed: false, reason: "A registry launch requires an unambiguous package and exact version on its official registry.", maliciousIds: [] as string[] });
  const packages: RegistryPackage[] = [];
  const npm = (value: string): boolean => { const match = /^(@[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|[A-Za-z0-9_.-]+)@(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.exec(value); if (!match) return false; packages.push({ ecosystem: "npm", name: match[1]!, version: match[2]! }); return true; };
  const python = (value: string): boolean => { const match = /^([A-Za-z0-9][A-Za-z0-9_.-]*)==(\d[0-9A-Za-z.!+_-]*)$/.exec(value); if (!match) return false; packages.push({ ecosystem: "PyPI", name: match[1]!, version: match[2]! }); return true; };
  if (runner === "npx") {
    while (["-y", "--yes", "--no"].includes(args[0] ?? "")) args.shift();
    if (!npm(args.shift() ?? "")) return reject();
  } else if (runner === "npm") {
    if (!["exec", "x"].includes(args.shift() ?? "")) return reject();
    while (args.length && args[0] !== "--") {
      const arg = args.shift()!;
      if (["-y", "--yes", "--no"].includes(arg)) continue;
      if (arg.startsWith("--package=")) { if (!npm(arg.slice(10))) return reject(); }
      else if (["--package", "-p"].includes(arg)) { if (!npm(args.shift() ?? "")) return reject(); }
      else return reject();
    }
    if (!packages.length || args.shift() !== "--" || !args.length) return reject();
  } else {
    if (runner === "pipx" && args.shift() !== "run") return reject();
    if (runner === "uv" && (args.shift() !== "tool" || args.shift() !== "run")) return reject();
    if (["--from", "--spec"].includes(args[0] ?? "")) { args.shift(); if (!python(args.shift() ?? "") || !args.length || args[0]!.startsWith("-")) return reject(); }
    else if (!python(args.shift() ?? "")) return reject();
  }
  if (packages.length > 20) return reject();
  for (const package_ of packages) { const result = await checkRegistryPackage(package_, query, signal); if (!result.allowed) return result; }
  return { allowed: true, reason: "All exact registry packages passed the known-malware check.", maliciousIds: [] };
}
