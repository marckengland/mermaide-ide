import { randomBytes } from "node:crypto";
import semver from "semver";
import type { MarketplaceGallery } from "./gallery.ts";
import { MarketplaceList, MarketplaceQuery, MarketplaceReview, MarketplaceApplied, ApplyMarketplace, PrepareMarketplace, MarketplaceReportRequest, MarketplaceReport, type MarketplaceItem } from "@mermaide/protocol";
import { canonical, publicKeyId, sha256 } from "../packages/signatures.ts";
import { verifyRegistryArchive, verifyRegistrySnapshot, inspectRegistrySnapshot, type RegistrySnapshot } from "../registry/feed.ts";
import { type Entry, type Settings, identity } from "../registry/schema.ts";
import { capabilityDiff } from "../plugins/capabilities.ts";
import { MarketplaceRegistry, type MarketplaceNetwork } from "./registry.ts";
import { MarketplaceStore, type MarketplaceState, type InstalledPackage } from "./store.ts";

const idOf = (entry: Entry) => `package:${entry.manifest.publisher}/${entry.manifest.name}`;
export interface MarketplaceRuntime {
  status?(id: string): { active: boolean; reason: string | null };
  enable(id: string, pkg: ReturnType<typeof verifyRegistryArchive>, bytes: Buffer): Promise<void>;
  disable(id: string): Promise<void>;
}
export interface MarketplaceOptions { readonly root: string; readonly settings: Settings; readonly network: MarketplaceNetwork; readonly runtime: MarketplaceRuntime; readonly version: string; readonly workspaceTrusted: () => boolean; readonly clock?: () => number; readonly gallery?: MarketplaceGallery; }
interface Pending { view: MarketplaceReview; before: string; sequence: number; entry: Entry; bytes: Buffer | undefined }
/** This service owns package authority. UI rows and archive-embedded keys never grant it. */
export class MarketplaceService {
  readonly #store: MarketplaceStore;
  readonly #registry: MarketplaceRegistry;
  readonly #closing = new AbortController();
  readonly #reviews = new Map<string, Pending>();
  readonly #active = new Set<string>();
  #state: MarketplaceState;
  #error: string | null = null;
  #tail: Promise<unknown> = Promise.resolve();
  #timer: ReturnType<typeof setInterval> | undefined;
  #browseRefresh: Promise<void> | undefined;
  #uncertain: boolean;
  readonly options: MarketplaceOptions;
  constructor(options: MarketplaceOptions) {
    this.options = options;
    this.#store = new MarketplaceStore(options.root); this.#registry = new MarketplaceRegistry(options.settings, options.network, this.#closing.signal);
    this.#uncertain = this.#store.updating();
    this.#state = this.#store.read() ?? { format: 1, registry: options.settings.registry, key: publicKeyId(options.settings.marketplaceKey), minimumSequence: 0, snapshot: null, installed: [] };
    if (this.#state.registry !== options.settings.registry || this.#state.key !== publicKeyId(options.settings.marketplaceKey)) throw Error("Marketplace cache belongs to a different trust root.");
    if (this.#state.snapshot) { const prior = inspectRegistrySnapshot(this.#snapshot()!, options.settings); if (prior.index.sequence !== this.#state.minimumSequence) throw Error("Marketplace accepted sequence is inconsistent."); }
    else if (this.#state.minimumSequence || this.#state.installed.length) throw Error("Marketplace cache has no verified snapshot.");
    this.#reclaim();
  }
  #now(): number { return (this.options.clock ?? Date.now)(); }
  #snapshot(): RegistrySnapshot | undefined { return this.#state.snapshot as RegistrySnapshot | undefined ?? undefined; }
  #fresh(): boolean { try { const snapshot = this.#snapshot(); return !this.#uncertain && !!snapshot && !!verifyRegistrySnapshot(snapshot, { settings: this.#registry.settings, now: new Date(this.#now()), minimumSequence: this.#state.minimumSequence }); } catch { return false; } }
  #entries(): Entry[] { return this.#snapshot() ? inspectRegistrySnapshot(this.#snapshot()!, this.#registry.settings).index.packages : []; }
  #revoked(entry: Entry): string | undefined { return this.#snapshot() ? inspectRegistrySnapshot(this.#snapshot()!, this.#registry.settings).revocations.entries.find(item => identity(item) === identity(entry.manifest))?.reason : undefined; }
  #installed(id: string): InstalledPackage | undefined { return this.#state.installed.find(item => item.id === id); }
  #before(id: string): string { return sha256(canonical(this.#installed(id) ?? null)); }
  #exclusive<T>(run: () => Promise<T>): Promise<T> { const result = this.#tail.then(() => { if (this.#closing.signal.aborted) throw Error("Marketplace is closed."); return run(); }); this.#tail = result.catch(() => {}); return result; }
  #reclaim(): void {
    for (const [id, pending] of this.#reviews) if (pending.view.expiresAt <= this.#now() || pending.before !== this.#before(pending.view.target) || !["disable", "remove"].includes(pending.view.operation) && pending.sequence !== this.#state.minimumSequence) this.#reviews.delete(id);
    try { this.#store.retainArchives(new Set([...this.#state.installed.map(item => item.archiveDigest), ...[...this.#reviews.values()].map(pending => pending.entry.archiveDigest)])); }
    catch { this.#error = "Some unreferenced archive files changed or could not be reclaimed. They remain inert."; }
  }
  #save(): void { this.#store.write(this.#state); }
  async start(): Promise<void> {
    if (this.#state.installed.length && this.options.workspaceTrusted()) { try { await this.refresh(); } catch { /* A fresh signed cache may restore approved packages offline. */ } }
    await this.#exclusive(() => this.#restore());
    if (!this.#timer) { this.#timer = setInterval(() => { if (this.#state.installed.length && this.options.workspaceTrusted()) void this.refresh().catch(() => {}); }, 6 * 60 * 60 * 1000); this.#timer.unref(); }
  }
  async #stop(id: string): Promise<void> { this.#active.delete(id); await this.options.runtime.disable(id); }
  async #restore(): Promise<void> {
    if (!this.#fresh() || !this.options.workspaceTrusted()) { for (const id of [...this.#active]) await this.#stop(id); return; }
    for (const installed of this.#state.installed) {
      if (!installed.enabled || this.#active.has(installed.id)) continue;
      const entry = this.#entries().find(entry => idOf(entry) === installed.id && entry.manifest.version === installed.version && entry.archiveDigest === installed.archiveDigest);
      if (!entry || this.#revoked(entry)) continue;
      if (!this.#compatible(entry)) { installed.reason = "This package is incompatible with the running Mermaide version."; await this.#stop(installed.id); continue; }
      try {
        const bytes = this.#store.archive(installed.archiveDigest); if (!bytes) throw Error("Installed bytes unavailable.");
        const pkg = verifyRegistryArchive(bytes, entry, this.#registry.settings);
        if (canonical(pkg.manifest.capabilities) !== canonical(installed.capabilities)) throw Error("Installed capability approval changed.");
        await this.options.runtime.enable(installed.id, pkg, bytes); this.#active.add(installed.id);
      } catch { installed.reason = "Package activation failed; review the installation before enabling it."; installed.enabled = false; await this.#stop(installed.id); this.#save(); }
    }
  }
  refresh(): Promise<void> { return this.#exclusive(async () => {
    const wasUncertain = this.#uncertain; let began = false, admitted = false;
    try {
      this.#store.beginUpdate(); began = true;
      const snapshot = await this.#registry.snapshot(new Date(this.#now()), this.#state.minimumSequence, this.#snapshot());
      const checked = inspectRegistrySnapshot(snapshot, this.#registry.settings);
      admitted = true; this.#uncertain = true;
      this.#state.snapshot = snapshot; this.#state.minimumSequence = checked.index.sequence;
      const revoked: string[] = [];
      for (const installed of this.#state.installed) {
        const item = checked.revocations.entries.find(item => `${item.publisher}/${item.name}@${item.version}` === installed.id.slice(8) + "@" + installed.version);
        if (item) { installed.enabled = false; installed.reason = item.reason; revoked.push(installed.id); }
      }
      this.#save();
      for (const id of revoked) await this.#stop(id);
      this.#uncertain = false; this.#error = null; await this.#restore(); this.#store.finishUpdate();
    } catch (error) {
      this.#error = "The registry could not be refreshed. Only a still-valid signed cache is available.";
      if (began && !admitted && !wasUncertain) { try { this.#store.finishUpdate(); } catch { this.#uncertain = true; } }
      else this.#uncertain = true;
      if (!this.#fresh()) for (const id of [...this.#active]) await this.#stop(id);
      throw error;
    }
  }); }
  canRun(id: string): boolean { const item = this.#installed(id), entry = item && this.#entries().find(entry => idOf(entry) === id && entry.archiveDigest === item.archiveDigest); return !this.#closing.signal.aborted && this.#fresh() && this.options.workspaceTrusted() && !!item?.enabled && !!entry && !this.#revoked(entry) && this.#compatible(entry); }
  #compatible(entry: Entry): boolean { return (!entry.manifest.engines.extensionApi || entry.manifest.engines.extensionApi === "1") && semver.valid(this.options.version) !== null && semver.validRange(entry.manifest.engines.mermaide) !== null && semver.satisfies(this.options.version, entry.manifest.engines.mermaide); }
  #view(entry: Entry): MarketplaceItem {
    const installed = this.#installed(idOf(entry)), runtime = this.options.runtime.status?.(idOf(entry)), proof = entry.verification && Date.parse(entry.verification.expiresAt) > this.#now() ? entry.verification : null;
    const installedEntry = installed ? this.#entries().find(item => item.archiveDigest === installed.archiveDigest) : undefined;
    return { id: idOf(entry), source: "package", kind: entry.manifest.type, publisher: entry.manifest.publisher, name: entry.manifest.name, version: entry.manifest.version, description: entry.manifest.description ?? "", verified: proof !== null, verifiedDomain: proof?.domain ?? null, installCount: entry.installCount, scan: "passed", license: entry.manifest.license, changelog: entry.changelog, capabilities: structuredClone(entry.manifest.capabilities), compatible: this.#compatible(entry), versions: this.#entries().filter(item => idOf(item) === idOf(entry) && !this.#revoked(item)).map(item => item.manifest.version).sort(semver.rcompare), installed: installed ? { version: installed.version, enabled: installed.enabled, active: this.canRun(installed.id) && this.#active.has(installed.id) && runtime?.active !== false, reason: runtime?.reason ?? installed.reason ?? (!this.#fresh() ? "A current signed registry snapshot is required." : !this.options.workspaceTrusted() ? "Review workspace trust before activation." : installedEntry && this.#revoked(installedEntry) || null), updateAvailable: semver.gt(entry.manifest.version, installed.version) } : null };
  }
  async list(input: MarketplaceQuery): Promise<ReturnType<typeof MarketplaceList.parse>> {
    const query = MarketplaceQuery.parse(input);
    if (!this.#fresh() && (query.kind !== "installed" || this.#state.installed.length)) {
      this.#browseRefresh ??= this.refresh().catch(() => {}).finally(() => { this.#browseRefresh = undefined; });
      await this.#browseRefresh;
    }
    if (this.#state.installed.some(item => item.enabled && !this.#active.has(item.id)) && this.#fresh() && this.options.workspaceTrusted()) await this.#exclusive(() => this.#restore());
    const latest = new Map<string, Entry>();
    for (const entry of this.#entries().sort((a, b) => semver.compare(a.manifest.version, b.manifest.version))) if (!this.#revoked(entry) || this.#installed(idOf(entry))?.version === entry.manifest.version && !latest.has(idOf(entry))) latest.set(idOf(entry), entry);
    const needle = query.query.toLowerCase();
    const rows = [...latest.values()].map(entry => this.#view(entry)).filter(item => (query.kind === "all" || query.kind === "installed" ? query.kind !== "installed" || !!item.installed : item.kind === query.kind) && `${item.publisher} ${item.name} ${item.description}`.toLowerCase().includes(needle)).sort((a, b) => a.id.localeCompare(b.id));
    let editor: { items: MarketplaceItem[]; nextOffset: number | null } = { items: [], nextOffset: null }, editorError: string | null = null;
    if (this.options.gallery && query.kind !== "installed") { try { editor = await this.options.gallery.search(query); } catch { editorError = "The editor gallery is unavailable or blocked by network policy."; } }
    return MarketplaceList.parse({ items: [...rows.slice(query.offset, query.offset + 25), ...editor.items], nextOffset: rows.length > query.offset + 25 || editor.nextOffset !== null ? query.offset + 25 : null, registry: { sequence: this.#state.minimumSequence, fresh: this.#fresh(), error: this.#error }, editorError });
  }
  prepare(input: PrepareMarketplace): Promise<MarketplaceReview> { return this.#exclusive(async () => {
    this.#reclaim();
    const request = PrepareMarketplace.parse(input), previous = this.#installed(request.id), destructive = request.operation === "disable" || request.operation === "remove";
    if (!request.id.startsWith("package:")) throw Error("Editor operations require the native Marketplace host.");
    if (!destructive && (!this.#fresh() || !this.options.workspaceTrusted())) throw Error("A current signed registry and workspace trust are required.");
    if (request.operation === "install" ? !!previous : !previous) throw Error("The package installation state changed.");
    const version = request.version ?? (destructive || request.operation === "enable" ? previous?.version : undefined);
    const entry = this.#entries().filter(entry => idOf(entry) === request.id && (!version || entry.manifest.version === version)).sort((a, b) => semver.rcompare(a.manifest.version, b.manifest.version))[0];
    if (!entry || !destructive && (this.#revoked(entry) || !this.#compatible(entry))) throw Error("This package version is revoked, unavailable or incompatible.");
    if (request.operation === "update" && previous && !semver.gt(entry.manifest.version, previous.version)) throw Error("An update must advance the installed version.");
    let bytes: Buffer | undefined;
    if (!destructive) { bytes = this.#store.archive(entry.archiveDigest) ?? await this.#registry.archive(entry); verifyRegistryArchive(bytes, entry, this.#registry.settings); this.#store.cache(entry.archiveDigest, bytes); }
    const id = randomBytes(24).toString("hex"), before = this.#before(request.id), sequence = this.#state.minimumSequence;
    const approval = sha256(canonical({ id, request, archive: entry.archiveDigest, before, sequence }));
    const view = MarketplaceReview.parse({ id, digest: approval, archiveDigest: entry.archiveDigest, target: request.id, source: "package", operation: request.operation, version: entry.manifest.version, capabilities: entry.manifest.capabilities, added: previous ? capabilityDiff(previous.capabilities, entry.manifest.capabilities) : [], expiresAt: this.#now() + 300000, item: this.#view(entry), warning: null });
    for (const [key, value] of this.#reviews) if (value.view.expiresAt <= this.#now()) this.#reviews.delete(key);
    if (this.#reviews.size >= 20) throw Error("Too many pending package reviews.");
    this.#reviews.set(id, { view: structuredClone(view), before, sequence, entry, bytes }); return structuredClone(view);
  }); }
  apply(input: ApplyMarketplace): Promise<MarketplaceApplied> { return this.#exclusive(async () => {
    const request = ApplyMarketplace.parse(input), pending = this.#reviews.get(request.review);
    if (!pending || !request.reviewed || request.digest !== pending.view.digest || pending.view.expiresAt <= this.#now() || pending.before !== this.#before(pending.view.target)) throw Error("The package review is missing, stale or unconfirmed.");
    const { view, entry, bytes } = pending, destructive = view.operation === "disable" || view.operation === "remove";
    if (!destructive && (!this.#fresh() || !this.options.workspaceTrusted() || pending.sequence !== this.#state.minimumSequence || this.#revoked(entry))) throw Error("Registry authority changed; prepare a new package review.");
    this.#reviews.delete(request.review);
    const before = this.#installed(view.target), previous = before ? structuredClone(before) : undefined;
    const priorState = structuredClone(this.#state);
    try {
      this.#store.beginUpdate();
      if (destructive) {
      if (before) { before.enabled = false; this.#save(); }
      await this.#stop(view.target);
      if (view.operation === "remove") { this.#state.installed = this.#state.installed.filter(item => item.id !== view.target); this.#save();  }
      } else {
      if (!bytes) throw Error("Reviewed package bytes are unavailable.");
      const pkg = verifyRegistryArchive(bytes, entry, this.#registry.settings), enabled = view.operation === "update" ? previous!.enabled : true;
      this.#state.installed = this.#state.installed.filter(item => item.id !== view.target);
      this.#state.installed.push({ id: view.target, version: view.version, archiveDigest: entry.archiveDigest, enabled, reason: null, capabilities: structuredClone(pkg.manifest.capabilities) }); this.#save();
        await this.#stop(view.target); if (enabled) { await this.options.runtime.enable(view.target, pkg, bytes); this.#active.add(view.target); }
      }
      this.#store.finishUpdate();
    } catch (error) {
      let stopped = true;
      try { await this.#stop(view.target); } catch { stopped = false; }
      this.#state = priorState;
      const retained = this.#installed(view.target);
      if (destructive && retained) { retained.enabled = false; retained.reason = "The package was disabled, but cleanup could not finish."; }
      try {
        this.#save();
        if (!stopped) throw Error("Package shutdown is incomplete.");
        await this.#restore(); this.#store.finishUpdate();
      } catch {
        this.#uncertain = true;
        for (const id of [...this.#active]) await this.#stop(id);
      }
      throw error;
    }
    this.#reclaim();
    return MarketplaceApplied.parse({ applied: true, id: view.target, operation: view.operation, message: "The reviewed Marketplace change was applied.", native: null });
  }); }
  item(id: string, version: string): MarketplaceItem {
    const request = PrepareMarketplace.parse({ id, version, operation: "install" });
    const entry = this.#entries().find(entry => idOf(entry) === request.id && entry.manifest.version === version);
    if (!entry) throw Error("The selected package version is unavailable."); return this.#view(entry);
  }
  async editor(id: string, version: string): Promise<MarketplaceItem> { if (!this.options.gallery || !this.options.workspaceTrusted() || this.#closing.signal.aborted) throw Error("Editor gallery inspection requires workspace trust."); return this.options.gallery.inspect(id, version); }
  report(input: ReturnType<typeof MarketplaceReportRequest.parse>): ReturnType<typeof MarketplaceReport.parse> {
    const request = MarketplaceReportRequest.parse(input);
    if (request.id.startsWith("editor:")) { const [namespace, name] = request.id.slice(7).split("."); return MarketplaceReport.parse({ url: `https://open-vsx.org/extension/${namespace}/${name}`, identity: request.id.slice(7) + "@" + request.version, notice: "Opens the editor extension page. Review and submit any report yourself; nothing has been posted." }); }
    if (!this.#entries().some(entry => idOf(entry) === request.id && entry.manifest.version === request.version)) throw Error("The selected package version is unavailable.");
    const identity = request.id.slice(8) + "@" + request.version;
    const url = new URL("https://github.com/" + this.#registry.settings.registry + "/issues/new");
    url.searchParams.set("title", "Package report: " + identity); url.searchParams.set("body", "Package: " + identity + "\n\nDescribe the issue. Do not include secrets or private project contents.");
    return MarketplaceReport.parse({ url: url.href, identity, notice: "Opens a report draft. Review its contents and submit it yourself; no report has been sent." });
  }
  async close(): Promise<void> { if (this.#timer) clearInterval(this.#timer); this.#closing.abort(); await this.#tail; this.#reviews.clear(); this.#reclaim(); for (const id of [...this.#active]) await this.#stop(id); }
}
