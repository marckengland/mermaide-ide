import { readFileSync, lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { Settings } from "./schema.ts";
import { readRegistryJson } from "./files.ts";
import { scanRepository, releaseRepository, verifySite } from "./repository.ts";
import { boundedResponse } from "./http.ts";
import { remoteCommand } from "./remote.ts";

interface RegistryNetwork { fetch: typeof fetch; lookup: (name: string) => Promise<string[][]> }
async function osv(network: RegistryNetwork, query: unknown, signal?: AbortSignal) {
  const response = await network.fetch("https://api.osv.dev/v1/query", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(query), redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]) });
  if (!response.ok) throw Error("OSV lookup failed");
  const bytes = await boundedResponse(response, 2 * 1024 * 1024); return JSON.parse(bytes.toString()) as unknown;
}
export async function registryCommand(argv: string[], network: RegistryNetwork) {
  const queryOsv = (query: unknown, signal?: AbortSignal) => osv(network, query, signal);
  const [command, ...args] = argv, flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) { const name = args[i]!, value = args[i + 1]; if (!/^--[a-z-]+$/.test(name) || value === undefined || value.startsWith("--") || flags.has(name)) throw Error("Invalid registry command options."); flags.set(name, value); }
  const allowed = new Set(["--source", "--output", "--previous", "--key-file", "--key-env", "--site", "--minimum-sequence", "--pr", "--base", "--receipt", "--head"]);
  if ([...flags.keys()].some(flag => !allowed.has(flag))) throw Error("Unknown registry command option.");
  const get = (name: string) => { const value = flags.get(name); if (!value) throw Error("Missing registry command option " + name); return value; };
  const source = resolve(get("--source")), now = new Date();
  if (["fetch-pr", "previous", "publish"].includes(command ?? "")) return remoteCommand(command!, flags, source, { fetch: network.fetch, ...(process.env.GITHUB_TOKEN ? { token: process.env.GITHUB_TOKEN } : {}) });
  if (command === "scan") { const result = await scanRepository({ source, now, osv: queryOsv, ...(flags.has("--previous") ? { previous: resolve(get("--previous")) } : {}) }); return { status: result.releaseAllowed ? result.retainedRevoked.length ? "revocation-only" : "passed" : "blocked", reports: result.reports, retainedRevoked: result.retainedRevoked }; }
  if (command === "verify") { const minimumSequence = z.coerce.number().int().nonnegative().parse(get("--minimum-sequence")); return verifySite({ directory: resolve(get("--site")), settings: Settings.parse(readRegistryJson(source, "registry.json")), now, minimumSequence }); }
  if (command !== "release") throw Error("Use registry-tool.mjs scan, release, verify, fetch-pr, previous or publish.");
  if (Number(flags.has("--key-file")) + Number(flags.has("--key-env")) !== 1) throw Error("Exactly one release key source is required.");
  const checked = await scanRepository({ source, now, osv: queryOsv, ...(flags.has("--previous") ? { previous: resolve(get("--previous")) } : {}) });
  if (!checked.releaseAllowed) throw Error("Registry release blocked by scan findings.");
  let key: string;
  if (flags.has("--key-env")) { const name = get("--key-env"); if (!/^[A-Z][A-Z0-9_]{0,99}$/.test(name) || !process.env[name]) throw Error("Release key environment reference is unavailable."); key = process.env[name]!; }
  else { const file = realpathSync(resolve(get("--key-file"))), realSource = realpathSync(source), info = lstatSync(file); if (!info.isFile() || info.isSymbolicLink() || info.size > 8192 || (info.mode & 0o077) !== 0 || file === realSource || file.startsWith(realSource + "/")) throw Error("Release key must be a private regular file outside the registry source."); key = readFileSync(file, "utf8"); }
  return releaseRepository({ source, now, osv: queryOsv, key, output: resolve(get("--output")), lookup: network.lookup, ...(flags.has("--previous") ? { previous: resolve(get("--previous")) } : {}) });
}
