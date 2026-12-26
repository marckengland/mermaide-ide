import { acquireExclusiveLock } from "@mermaide/storage";
import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ExternalAgent, ExternalCommand, ExternalRegistryDocument } from "@mermaide/protocol";
import type { EgressRequest } from "@mermaide/egress";
import curated from "../../../../../registry/external-agents.json" with { type: "json" };
import { registryJson } from "../registry-json.ts";
import { commandIdentity } from "./command-identity.ts";
export const PUBLIC_ACP_REGISTRY = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const Settings = z.object({ public: z.boolean(), commands: z.array(ExternalCommand).max(100), hosts: z.record(z.string(), ExternalCommand.shape.hosts).default({}), notices: z.record(z.string(), z.object({ version: z.literal(1), fingerprint: z.string().regex(/^[a-f0-9]{64}$/), identity: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional() }).strict()).default({}), localServers: z.record(z.string(), z.boolean()).default({}) }).strict();
const Cache = z.object({ at: z.number().nonnegative(), document: ExternalRegistryDocument }).strict();
export type ExternalEntry = (ExternalAgent | ExternalCommand) & { source: "curated" | "public" | "custom"; fingerprint: string; localServers?: boolean };
export const fingerprint = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export async function atomicJson(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try { await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" }); await rename(temp, path); }
  finally { await rm(temp, { force: true }); }
}
interface Options { directory: string; network: { readonly fetch: (url: string, request: EgressRequest) => Promise<Response> }; clock?: () => number; cwd?: string }
export class ExternalRegistry {
  readonly #options: Options;
  #queue: Promise<unknown> = Promise.resolve();
  constructor(options: Options) { this.#options = options; }
  async #settings() {
    try { return Settings.parse(JSON.parse(await readFile(join(this.#options.directory, "settings.json"), "utf8"))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { public: false, commands: [], hosts: {}, notices: {}, localServers: {} }; throw new Error("External-agent settings are invalid; review them before continuing."); }
  }
  async #mutate(edit: (value: z.infer<typeof Settings>) => void): Promise<void> {
    const next = this.#queue.catch(() => {}).then(async () => { await mkdir(this.#options.directory, { recursive: true, mode: 0o700 }); const lock = acquireExclusiveLock(join(this.#options.directory, "settings.lock.db")); if (!lock) throw new Error("External-agent settings are busy in another Core; retry after it finishes."); try { const value = await this.#settings(); edit(value); await atomicJson(join(this.#options.directory, "settings.json"), value); } finally { lock.release(); } });
    this.#queue = next; await next;
  }
  async setPublic(enabled: boolean): Promise<void> { await this.#mutate(value => { value.public = enabled; }); }
  async setHosts(id: string, hosts: readonly string[]): Promise<void> {
    if (!(await this.list()).agents.some(agent => agent.id === id)) throw new Error("Unknown external agent.");
    const value = ExternalCommand.shape.hosts.parse(hosts);
    await this.#mutate(settings => { settings.hosts[id] = value; });
  }
  admissionIdentity(id: string): string {
    try { const settings = Settings.parse(JSON.parse(readFileSync(join(this.#options.directory, "settings.json"), "utf8"))); return fingerprint({ command: settings.commands.find(command => command.id === id) ?? null, hosts: settings.hosts[id] ?? null, localServers: settings.localServers[id] === true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return fingerprint({ command: null, hosts: null, localServers: false }); throw new Error("External-agent authority cannot be inspected."); }
  }
  async approvedHosts(id: string): Promise<string[] | undefined> { return (await this.#settings()).hosts[id]; }
  async localServersAllowed(id: string): Promise<boolean> { return (await this.#settings()).localServers[id] === true; }
  async setLocalServers(id: string, enabled: boolean): Promise<void> {
    if (!(await this.list()).agents.some(agent => agent.id === id)) throw new Error("Unknown external agent.");
    await this.#mutate(settings => { settings.localServers[id] = enabled; });
  }
  async add(input: ExternalCommand): Promise<ExternalEntry> {
    const command = ExternalCommand.parse(input);
    if ((await this.list()).agents.some(agent => agent.id === command.id)) throw new Error("An agent with that ID already exists.");
    await this.#mutate(value => { if (value.commands.some(agent => agent.id === command.id)) throw new Error("An agent with that ID already exists."); value.commands.push(command); });
    return this.#entry(command, "custom");
  }
  #entry(value: ExternalAgent | ExternalCommand, source: ExternalEntry["source"]): ExternalEntry { return { ...value, source, fingerprint: fingerprint({ source, value }) }; }
  async list(): Promise<{ agents: ExternalEntry[]; public: boolean; warning?: string }> {
    const settings = await this.#settings();
    const agents = ExternalRegistryDocument.parse(curated).agents.map(agent => this.#entry(agent, "curated"));
    let warning: string | undefined;
    if (settings.public) {
      let cache: z.infer<typeof Cache> | undefined;
      try { cache = Cache.parse(JSON.parse(await readFile(join(this.#options.directory, "public-cache.json"), "utf8"))); } catch { /* Invalid caches are never admitted. */ }
      const now = (this.#options.clock ?? Date.now)();
      if (!cache || cache.at > now || now - cache.at >= 86_400_000) {
        try {
          const document = ExternalRegistryDocument.parse(await registryJson(this.#options.network, PUBLIC_ACP_REGISTRY, { signal: AbortSignal.timeout(20_000) }, 4_194_304));
          cache = { at: now, document }; await mkdir(this.#options.directory, { recursive: true, mode: 0o700 }); await atomicJson(join(this.#options.directory, "public-cache.json"), cache);
        } catch { warning = cache ? "Public registry refresh failed; showing the last validated cache." : "Public registry unavailable; showing local agents only."; }
      }
      for (const agent of cache?.document.agents ?? []) if (!agents.some(entry => entry.id === agent.id) && !settings.commands.some(entry => entry.id === agent.id)) agents.push(this.#entry({ ...agent, hosts: [] }, "public"));
    }
    agents.push(...settings.commands.map(agent => this.#entry(agent, "custom")));
    return { agents: agents.map(agent => ({ ...agent, hosts: settings.hosts[agent.id] ?? agent.hosts, localServers: settings.localServers[agent.id] === true })), public: settings.public, ...(warning ? { warning } : {}) };
  }
  async resolve(id: string, expected: string): Promise<ExternalEntry> {
    const entry = (await this.list()).agents.find(agent => agent.id === id);
    if (!entry || entry.fingerprint !== expected) throw new Error("Agent source changed; inspect and select it again.");
    return entry;
  }
  async noticeAccepted(id: string, expected: string, stagedIdentity?: string): Promise<boolean> {
    const saved = (await this.#settings()).notices?.[id];
    return saved?.fingerprint === expected && (stagedIdentity === undefined || saved.identity === stagedIdentity) && saved.identity === await this.noticeIdentity(id, expected);
  }
  async noticeIdentity(id: string, expected: string): Promise<string | null> {
    const entry = await this.resolve(id, expected);
    return "command" in entry ? commandIdentity(entry.command, entry.args, this.#options.cwd ?? process.cwd()) : null;
  }
  async acceptNotice(id: string, expected: string, selectedIdentity?: string | null): Promise<void> {
    const identity = await this.noticeIdentity(id, expected);
    if (selectedIdentity !== undefined && selectedIdentity !== identity) throw new Error("External command changed before notice acknowledgement.");
    await this.#mutate(value => { value.notices ??= {}; value.notices[id] = { version: 1, fingerprint: expected, identity }; });
  }
}
