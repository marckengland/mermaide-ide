import { z } from "zod";
const Id = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const Arg = z.string().max(32_768).refine(value => !value.includes("\0"));
const Https = z.url().refine(value => { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password && !url.hash; });
const Environment = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), Arg).optional();
const Package = z.object({ package: z.string().min(1).max(300), args: z.array(Arg).max(100).optional(), env: Environment });
const Binary = z.object({ archive: Https, sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(), cmd: Arg.min(1), args: z.array(Arg).max(100).optional(), env: Environment });
export const ExternalAgent = z.object({ id: Id, name: z.string().min(1).max(120), version: z.string().min(1).max(100), distribution: z.object({ npx: Package.optional(), uvx: Package.optional(), binary: z.record(z.string().max(80), Binary).optional() }).refine(value => value.npx || value.uvx || value.binary), hosts: z.array(z.string().regex(/^[a-z0-9][a-z0-9.-]*$/)).max(40).default([]), provenance: Https.optional() });
export type ExternalAgent = z.infer<typeof ExternalAgent>;
export const ExternalRegistryDocument = z.object({ version: z.literal("1.0.0"), agents: z.array(ExternalAgent).max(1000) });
export const ExternalCommand = z.object({ id: Id, name: z.string().min(1).max(120), command: Arg.min(1), args: z.array(Arg).max(100), hosts: z.array(z.string().regex(/^[a-z0-9][a-z0-9.-]*$/)).max(40) }).strict();
export type ExternalCommand = z.infer<typeof ExternalCommand>;
const EntryFields = { source: z.enum(["curated", "public", "custom"]), fingerprint: z.string().regex(/^[a-f0-9]{64}$/), installed: z.boolean(), problem: z.string().max(1000).optional(), checksumVerified: z.boolean().optional(), localServers: z.boolean().default(false) };
export const ExternalInventoryEntry = z.union([ExternalAgent.extend(EntryFields), ExternalCommand.extend(EntryFields)]);
export const ExternalInventory = z.object({ agents: z.array(ExternalInventoryEntry).max(2000), public: z.boolean(), warning: z.string().optional() }).strict().meta({ id: "ExternalInventory" });
export type ExternalInventory = z.infer<typeof ExternalInventory>;
export const ExternalSettings = z.object({ public: z.boolean(), agent: z.object({ id: Id, hosts: ExternalCommand.shape.hosts, localServers: z.boolean().optional() }).strict().optional() }).strict();
export const ExternalParams = z.object({ id: Id }).strict();
export const ExternalInstallRequest = z.object({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export interface ExternalAgentsPort {
  inventory(): Promise<ExternalInventory>;
  settings(value: z.infer<typeof ExternalSettings>): Promise<ExternalInventory>;
  add(value: ExternalCommand): Promise<ExternalInventory>;
  install(id: string, value: z.infer<typeof ExternalInstallRequest>): Promise<ExternalInventory>;
}
