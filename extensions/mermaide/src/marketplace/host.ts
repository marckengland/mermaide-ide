import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { MarketplaceList, MarketplaceItem, MarketplaceQuery, MarketplaceReview, PrepareMarketplace, ApplyMarketplace, MarketplaceApplied, MarketplaceReport, MarketplaceReportRequest, MarketplaceContributions, type RouteId } from "@mermaide/protocol";
import type { RelayHandlers } from "../bridge/relay.ts";
const NativeRows = z.array(z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/), version: z.string().min(1).max(256), name: z.string().max(256), publisher: z.string().max(256), description: z.string().max(10000), enabled: z.boolean(), reloadRequired: z.boolean(), updateAvailable: z.boolean() }).strict()).max(5000);
type NativeRow = z.infer<typeof NativeRows>[number];
type Call = NonNullable<RelayHandlers["call"]>;
interface Options { owner(): object | undefined; trusted(): boolean; call: Call; native(input: Record<string, unknown>): Promise<unknown>; openReport(url: string): Promise<boolean>; clock?: () => number; scope?: () => string | undefined }
interface Pending { review: MarketplaceReview; owner: object; before: string; item: MarketplaceItem }
const fingerprint = (row: NativeRow | undefined) => JSON.stringify(row ? { id: row.id, version: row.version, enabled: row.enabled, reloadRequired: row.reloadRequired } : null);
const failure = () => ({ ok: false as const, error: { status: 409, code: "conflict", message: "Marketplace state changed or the operation is unavailable. Refresh and review it again." } });
/** This host owns the native half of a review. Core package approvals cannot authorize a VSIX. */
export class MarketplaceHost {
 #themeStamp: string | undefined;
 #lastScope: string | undefined;
 readonly #pending = new Map<string, Pending>();
 #tail: Promise<unknown> = Promise.resolve();
 readonly options: Options;
 constructor(options: Options) { this.options = options; }
 #now() { return (this.options.clock ?? Date.now)(); }
 #rows(candidates: { id: string; version: string }[] = []) { return this.options.native({ operation: "list", candidates }).then(value => NativeRows.parse(value)); }
 #installed(item: MarketplaceItem, rows: NativeRow[]): MarketplaceItem {
  const local = rows.find(row => "editor:" + row.id === item.id);
  return { ...item, installed: local ? { version: local.version, enabled: local.enabled, active: local.enabled && !local.reloadRequired, reason: local.reloadRequired ? "Reload or restart extensions to apply the native change." : null, updateAvailable: local.updateAvailable } : null };
 }
 call: Call = (route, request) => {
  // Read requests may overlap; mutation reviews and native operations share one queue.
  if (["prepareMarketplace", "applyMarketplace", "reportMarketplace"].includes(route)) { const result = this.#tail.then(() => this.#call(route, request)); this.#tail = result.catch(() => {}); return result; }
  return this.#call(route, request);
 };
 async #call(route: RouteId, request: Parameters<Call>[1]): ReturnType<Call> {
  try {
   const owner = this.options.owner(); if (!owner) return failure();
   if (route === "listMarketplace" || route === "refreshMarketplace") {
    const query = MarketplaceQuery.parse(request.query ?? {}), result = await this.options.call(route, request); if (!result.ok) return result;
    const value = MarketplaceList.parse(result.value), rows = await this.#rows(value.items.filter(item => item.source === "editor").map(item => ({ id: item.id.slice(7), version: item.version }))); if (owner !== this.options.owner()) return failure();
    value.items = value.items.map(item => item.source === "editor" ? this.#installed(item, rows) : item);
    if (query.kind === "installed") {
     const metadata = new Map(value.items.filter(item => item.source === "editor").map(item => [item.id, item])), needle = query.query.toLowerCase();
     const native = rows.filter(row => `${row.id} ${row.description}`.toLowerCase().includes(needle)).sort((a, b) => a.id.localeCompare(b.id));
     value.items = [...value.items.filter(item => item.source === "package" && item.installed), ...native.slice(query.offset, query.offset + 25).map(row => this.#installed(metadata.get("editor:" + row.id) ?? MarketplaceItem.parse({ id: "editor:" + row.id, source: "editor", kind: "extension", publisher: row.publisher, name: row.name, version: row.version, description: row.description, verified: false, verifiedDomain: null, installCount: null, scan: "unavailable", license: null, changelog: null, capabilities: null, compatible: false, versions: [row.version], installed: null }), rows))];
     if (native.length > query.offset + 25) value.nextOffset = query.offset + 25;
    }
    return { ok: true, value: MarketplaceList.parse(value) };
   }
   if (route === "prepareMarketplace") {
    const input = PrepareMarketplace.parse(request.body); if (input.id.startsWith("package:")) return this.options.call(route, { body: input });
    if (!this.options.trusted()) return failure();
    const rows = await this.#rows(input.version ? [{ id: input.id.slice(7), version: input.version }] : []), prior = rows.find(row => "editor:" + row.id === input.id);
    if (input.operation === "install" ? !!prior : !prior) return failure();
    if (input.operation === "update" && !prior?.updateAvailable) return failure();
    const destructive = ["enable", "disable", "remove"].includes(input.operation), selected = input.version ?? prior?.version;
    if (!selected) return failure();
    let item: MarketplaceItem;
    if (destructive && prior) item = MarketplaceItem.parse({ id: input.id, source: "editor", kind: "extension", publisher: prior.publisher, name: prior.name, version: prior.version, description: prior.description, verified: false, verifiedDomain: null, installCount: null, scan: "unavailable", license: null, changelog: null, capabilities: null, compatible: false, versions: [prior.version], installed: null });
    else { const inspected = await this.options.call("inspectMarketplaceEditor", { query: { id: input.id, version: selected } }); if (!inspected.ok) return inspected; item = MarketplaceItem.parse(inspected.value); if (item.id !== input.id || item.version !== selected || !item.compatible) return failure(); }
    if (owner !== this.options.owner()) return failure();
    const id = randomBytes(24).toString("hex"), before = fingerprint(prior), digest = createHash("sha256").update(JSON.stringify({ id, input, before, item })).digest("hex");
    const review = MarketplaceReview.parse({ id, digest, archiveDigest: null, target: input.id, source: "editor", operation: input.operation, version: item.version, capabilities: null, added: [], expiresAt: this.#now() + 300000, item: this.#installed(item, rows), warning: "Editor extensions run with native editor authority. Mermaide package signatures, scanning and declared-capability isolation do not apply. Native changes may require a reload." });
    for (const [id, pending] of this.#pending) if (pending.review.expiresAt <= this.#now()) this.#pending.delete(id);
    if (this.#pending.size >= 20) return failure();
    this.#pending.set(id, { owner, review, before, item }); return { ok: true, value: review };
   }
   if (route === "applyMarketplace") {
    const input = ApplyMarketplace.parse(request.body), pending = this.#pending.get(input.review);
    if (!pending) { const result = await this.options.call(route, { body: input }); if (result.ok) await this.syncThemes(); return result; }
    this.#pending.delete(input.review);
    const review = pending.review;
    if (!input.reviewed || input.digest !== review.digest || review.expiresAt <= this.#now() || owner !== pending.owner || !this.options.trusted()) return failure();
    const prior = (await this.#rows()).find(row => "editor:" + row.id === review.target);
    if (fingerprint(prior) !== pending.before) return failure();
    if (!["enable", "disable", "remove"].includes(review.operation)) {
     const inspected = await this.options.call("inspectMarketplaceEditor", { query: { id: review.target, version: review.version } });
     if (!inspected.ok || JSON.stringify(MarketplaceItem.parse(inspected.value)) !== JSON.stringify(pending.item)) return failure();
    }
    if (owner !== this.options.owner() || !this.options.trusted()) return failure();
    const rows = NativeRows.parse(await this.options.native({ operation: review.operation, id: review.target.slice(7), version: review.version, before: prior?.version ?? null, beforeEnabled: prior?.enabled ?? null, reviewed: true })), actual = rows.find(row => "editor:" + row.id === review.target);
    if (owner !== this.options.owner() || (review.operation === "remove" ? !!actual : !actual || actual.version !== review.version || review.operation === "disable" && actual.enabled || review.operation === "enable" && !actual.enabled)) return failure();
    return { ok: true, value: MarketplaceApplied.parse({ applied: true, id: review.target, operation: review.operation, message: actual?.reloadRequired ? "Native change saved. Reload or restart extensions to finish applying it." : "Native editor change completed.", native: null }) };
   }
   if (route === "reportMarketplace") {
    const input = MarketplaceReportRequest.parse(request.body), result = await this.options.call(route, { body: input }); if (!result.ok) return result;
    const report = MarketplaceReport.parse(result.value); if (owner !== this.options.owner()) return failure();
    await this.options.openReport(report.url); return result;
   }
   return this.options.call(route, request);
  } catch { return failure(); }
 }
 async syncThemes(): Promise<void> {
  if (!this.options.scope) return;
  const owner = this.options.owner(), scope = this.options.scope() ?? this.#lastScope; if (!scope) return;
  this.#lastScope = scope;
  let themes: ReturnType<typeof MarketplaceContributions.parse>["themes"] = [];
  if (owner && this.options.trusted()) { const result = await this.options.call("getMarketplaceContributions", {}); if (owner !== this.options.owner()) return; if (result.ok) themes = MarketplaceContributions.parse(result.value).themes; }
  const stamp = JSON.stringify({ scope, themes }); if (stamp === this.#themeStamp) return;
  await this.options.native({ operation: "syncThemes", scope, themes }); this.#themeStamp = stamp;
 }
 dispose() { this.#pending.clear(); }
}
