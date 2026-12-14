import { z } from "zod";

const label = z.string().min(1).max(256), digest = z.string().regex(/^[a-f0-9]{64}$/);
export const MarketplaceKind = z.enum(["extension", "pearl", "skill", "agent", "command-pack", "hook-pack", "steering-pack", "prompt-pack", "connector", "model-provider", "plugin", "theme"]);
export const MarketplaceId = z.string().max(256).regex(/^(?:package:[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*|editor:[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*)$/);
export const PackageCapabilities = z.object({ fs: z.object({ read: z.array(z.string().min(1).max(1024)).max(100).optional(), write: z.array(z.string().min(1).max(1024)).max(100).optional() }).strict().optional(), network: z.array(z.string().min(1).max(2048)).max(100).optional(), shell: z.array(z.string().min(1).max(2048)).max(100).optional(), secrets: z.array(z.string().min(1).max(2048)).max(100).optional() }).strict();
export const MarketplaceInstalled = z.object({ version: label, enabled: z.boolean(), active: z.boolean(), reason: z.string().max(2000).nullable(), updateAvailable: z.boolean() }).strict();
export const MarketplaceItem = z.object({ id: MarketplaceId, source: z.enum(["package", "editor"]), kind: MarketplaceKind, publisher: label, name: label, version: label, description: z.string().max(10000), verified: z.boolean(), verifiedDomain: z.string().max(253).nullable(), installCount: z.number().int().nonnegative().nullable(), scan: z.enum(["passed", "unavailable"]), license: z.string().max(1000).nullable(), changelog: z.string().max(100000).nullable(), capabilities: PackageCapabilities.nullable(), compatible: z.boolean(), versions: z.array(label).max(1000), installed: MarketplaceInstalled.nullable() }).strict();
export const MarketplaceQuery = z.object({ query: z.string().max(200).default(""), kind: z.union([MarketplaceKind, z.literal("all"), z.literal("installed")]).default("all"), offset: z.coerce.number().int().min(0).max(10000).default(0) }).strict();
export const MarketplaceList = z.object({ items: z.array(MarketplaceItem).max(100), nextOffset: z.number().int().nonnegative().nullable(), registry: z.object({ sequence: z.number().int().nonnegative(), fresh: z.boolean(), error: z.string().max(2000).nullable() }).strict(), editorError: z.string().max(2000).nullable() }).strict().meta({ id: "MarketplaceList" });
export const MarketplaceOperation = z.enum(["install", "update", "enable", "disable", "remove"]);
export const PrepareMarketplace = z.object({ id: MarketplaceId, operation: MarketplaceOperation, version: label.optional() }).strict();
export const MarketplaceReview = z.object({ id: z.string().regex(/^[a-f0-9]{48}$/), digest, archiveDigest: digest.nullable(), target: MarketplaceId, source: z.enum(["package", "editor"]), operation: MarketplaceOperation, version: label, capabilities: PackageCapabilities.nullable(), added: z.array(z.object({ kind: label, value: z.string().max(2048) }).strict()).max(640), expiresAt: z.number().int().positive(), item: MarketplaceItem, warning: z.string().max(2000).nullable() }).strict().meta({ id: "MarketplaceReview" });
export const ApplyMarketplace = z.object({ review: z.string().regex(/^[a-f0-9]{48}$/), digest, reviewed: z.boolean() }).strict();
export const MarketplaceApplied = z.object({ applied: z.boolean(), id: MarketplaceId, operation: MarketplaceOperation, message: z.string().max(2000), native: z.object({ id: label, version: label, operation: MarketplaceOperation }).strict().nullable() }).strict().meta({ id: "MarketplaceApplied" });
export const MarketplaceReportRequest = z.object({ id: MarketplaceId, version: label }).strict();
export const MarketplaceReport = z.object({ url: z.string().url().max(4096), identity: label, notice: z.string().max(2000) }).strict().meta({ id: "MarketplaceReport" });
export type MarketplaceItem = z.infer<typeof MarketplaceItem>;
export type MarketplaceReview = z.infer<typeof MarketplaceReview>;
export type MarketplaceQuery = z.input<typeof MarketplaceQuery>;
export type PrepareMarketplace = z.infer<typeof PrepareMarketplace>;
export type ApplyMarketplace = z.infer<typeof ApplyMarketplace>;
export type MarketplaceApplied = z.infer<typeof MarketplaceApplied>;

export const MarketplaceEditorQuery = z.object({ id: MarketplaceId, version: label }).strict();
export const MarketplaceContributions = z.object({ themes: z.array(z.object({ id: MarketplaceId, name: label, json: z.string().max(1048576) }).strict()).max(50) }).strict().meta({ id: "MarketplaceContributions" });
