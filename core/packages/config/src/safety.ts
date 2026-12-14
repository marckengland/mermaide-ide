import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { canonicalPath, Redactor } from "@mermaide/policy";
import { BaseStore } from "./lock.ts";
import type { SourceLoad } from "./compile.ts";
import type { ConfigItem, ConfigScope } from "./model.ts";
import { isDeepStrictEqual } from "node:util";
import { prepareConfigWrite } from "./migrations/index.ts";
import { scanAgentConfig, type AgentConfigAudit, type ConfigScan, type ScanFinding } from "./safety-scanner.ts";
import { configFileKind, contained, fingerprint, frozenBytes, privateWrite, restoreFiles, snapshotFiles, validRelative, type FrozenFiles } from "./safety-files.ts";

export interface ConfigActivation { readonly mode: "auto" | "manual" | "fileMatch" | "always" | "disabled"; readonly patterns: readonly string[]; readonly reason: string | null }
export interface ConfigInstallSource { readonly kind: "folder" | "repository" | "registry" | "connector" | "mermaide" | "pearl"; readonly location: string; readonly ref: string | null; readonly revision: string | null; readonly sha256: string; readonly subpath?: string | undefined }
export interface LockedConfigVersion { readonly id: string; readonly source: ConfigInstallSource; readonly activation: ConfigActivation; readonly snapshot: FrozenFiles; readonly scan: ConfigScan; readonly at: string }
export interface InstalledConfig { readonly id: string; readonly kind: "skill" | "pearl"; readonly targetRoot: string; readonly scope?: ConfigScope; readonly mermaideRoot?: string; readonly source: ConfigInstallSource; readonly activation: ConfigActivation; readonly versionId: string; readonly versions: readonly LockedConfigVersion[] }
export interface SafetyFileChange { readonly beforeMode?: number | null | undefined; readonly afterMode?: number | null | undefined; readonly path: string; readonly beforeSha256: string | null; readonly afterSha256: string | null; readonly before: string | null; readonly after: string | null }
export interface SafetyReview {
  readonly id: string; readonly kind: string; readonly scope: ConfigScope; readonly source: { readonly connector: string; readonly path: string };
  readonly reviewId: string; readonly reviewHash: string; readonly files: Readonly<Record<string, string>>; readonly findingsHash: string; readonly findings: readonly ScanFinding[];
  readonly status: "unreviewed" | "quarantined" | "approved" | "untrusted"; readonly changes: readonly SafetyFileChange[];
}
interface Approval { readonly item: ConfigItem; readonly snapshot: FrozenFiles; readonly scan: ConfigScan; readonly approvedAt: string; readonly reason: string | null }
interface SafetyState { version: 1; trusted: boolean; approvals: Record<string, Approval>; installations: Record<string, InstalledConfig> }
type SafetyReviewSummary = Omit<SafetyReview, "changes">;
interface Inspection {
  readonly item: ConfigItem;
  readonly snapshot: FrozenFiles;
  readonly previous: FrozenFiles | undefined;
  readonly scan: ConfigScan;
  readonly review: SafetyReviewSummary;
  readonly complete: boolean;
}
export interface SafetyGateOptions {
  readonly workspace: string; readonly userConfigDir: string; readonly home: string; readonly dataDir: string;
  readonly redactor?: Redactor; readonly audit?: AgentConfigAudit; readonly readAccess?: (absolute: string) => { readonly allowed: boolean };
  /** An explicit host trust decision; content still requires its exact review. */
  readonly workspaceTrusted?: boolean;
}
export interface SafetyApproval { readonly overrideBlocks?: boolean; readonly reason?: string }
const HASH = /^[a-f0-9]{64}$/;
const safeKinds = new Set(["skill", "pearl", "hook", "mcp", "agent", "steering", "instructions", "command", "permission", "routing", "research"]);
const identity = (item: ConfigItem) => fingerprint([item.scope, item.kind, item.id, item.source.connector, canonicalPath(item.source.path)]);
const same = isDeepStrictEqual;

function changedFiles(before: FrozenFiles | undefined, after: FrozenFiles): string[] {
  return [...new Set([...Object.keys(before?.files ?? {}), ...Object.keys(after.files)])]
    .filter(file => !same(before?.files[file], after.files[file])).sort();
}

/** Exact-content admission is independent of the origin of a filesystem write. */
export class SafetyGate {
  readonly base: BaseStore;
  readonly roots: readonly string[];
  readonly dataDir: string;
  readonly #options: SafetyGateOptions;
  readonly #redactor: Redactor;
  readonly #stateFile: string;
  #inspections = new Map<string, Inspection>();
  #observed: ConfigItem[] = [];
  #inspected = false;
  #deferredReviews = false;
  readonly #withdrawn = new Set<string>();
  constructor(options: SafetyGateOptions) {
    this.#options = options; this.dataDir = path.resolve(options.dataDir); this.roots = [...new Set([options.workspace, options.home, options.userConfigDir].map((root) => canonicalPath(root)))];
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.dataDir).isDirectory() || lstatSync(this.dataDir).isSymbolicLink()) throw new Error("Safety data must be a private regular directory.");
    chmodSync(this.dataDir, 0o700); this.#stateFile = path.join(this.dataDir, "approved.json"); this.#redactor = options.redactor ?? new Redactor();
    const baseDir = path.join(this.dataDir, "base"); mkdirSync(baseDir, { recursive: true, mode: 0o700 }); this.base = new BaseStore(baseDir);
  }
  #state(): SafetyState {
    if (!existsSync(this.#stateFile)) return { version: 1, trusted: this.#options.workspaceTrusted ?? false, approvals: {}, installations: {} };
    if (!lstatSync(this.#stateFile).isFile() || lstatSync(this.#stateFile).isSymbolicLink()) throw new Error("Safety approval state is unavailable.");
    const value: unknown = JSON.parse(readFileSync(this.#stateFile, "utf8"));
    if (typeof value !== "object" || value === null || !("version" in value) || value.version !== 1 || !("trusted" in value) || typeof value.trusted !== "boolean" || !("approvals" in value) || typeof value.approvals !== "object" || value.approvals === null || !("installations" in value) || typeof value.installations !== "object" || value.installations === null) throw new Error("Safety approval state is invalid.");
    return value as SafetyState;
  }
  #save(state: SafetyState): void { privateWrite(this.#stateFile, JSON.stringify(state) + "\n"); }
  get workspaceTrusted(): boolean { return this.#state().trusted; }
  canMutate(): boolean { return !existsSync(path.join(this.dataDir, "pending-transaction.json")) && this.workspaceTrusted; }
  observedItems(): readonly ConfigItem[] { return [...this.#observed]; }
  #pendingReviews(): Inspection[] {
    return [...this.#inspections.values()].filter(entry => entry.review.status !== "approved")
      .sort((a, b) => a.review.reviewId.localeCompare(b.review.reviewId));
  }
  reviewSummaries(): SafetyReviewSummary[] { return this.#pendingReviews().map(entry => entry.review); }
  hasPendingReviews(): boolean {
    return this.#deferredReviews || [...this.#inspections.values()].some(entry => entry.review.status !== "approved");
  }

  /** Build redacted previews only for callers showing the review, using the inspected bytes. */
  reviews(): SafetyReview[] {
    return this.#pendingReviews().map(({ review, previous, snapshot }) => ({
      ...review, changes: this.changes(previous, snapshot),
    }));
  }
  installations(): InstalledConfig[] { return Object.values(this.#state().installations); }
  installed(id: string): InstalledConfig | undefined { return this.#state().installations[id]; }
  freeze(root: string, paths?: readonly string[]): FrozenFiles { return snapshotFiles({ root, ...(paths ? { paths } : {}), roots: this.roots, base: this.base, ...(this.#options.readAccess ? { readAccess: this.#options.readAccess } : {}) }); }
  snapshot(item: ConfigItem): FrozenFiles {
    const tree = item.kind === "skill" || item.kind === "pearl";
    const directory = path.dirname(item.source.path);
    const root = item.kind === "pearl" && path.basename(directory) === ".claude-plugin" && path.basename(item.source.path) === "plugin.json" ? path.dirname(directory) : directory;
    return this.freeze(root, tree ? undefined : [path.basename(item.source.path)]);
  }
  approvedHash(item: ConfigItem): string | undefined {
    const snapshot = this.approvedSnapshot(item);
    if (!snapshot) return undefined;
    const relative = path.relative(snapshot.root, canonicalPath(item.source.path)).split(path.sep).join("/");
    return snapshot.files[relative]?.sha256;
  }

  /** Exact approved bytes, never a second read of the mutable source file. */
  approvedText(item: ConfigItem): string | undefined {
    const hash = this.approvedHash(item);
    return hash === undefined ? undefined : this.base.get(hash)?.toString("utf8");
  }

  /** Return an isolated copy; callers cannot mutate stored approval authority. */
  approvedSnapshot(item: ConfigItem): FrozenFiles | undefined {
    try { if (!this.isApproved(item)) return undefined; const snapshot = item.pearl ? this.#bundleSnapshot(item) : this.#state().approvals[identity(item)]?.snapshot; return snapshot === undefined ? undefined : structuredClone(snapshot); } catch { return undefined; }
  }
  approvedFile(item: ConfigItem, relative: string): Buffer | undefined {
    if (!validRelative(relative)) return undefined;
    const snapshot = this.approvedSnapshot(item), hash = snapshot?.files[relative]?.sha256;
    return hash === undefined ? undefined : this.base.get(hash);
  }

  #bundleParent(item: ConfigItem): ConfigItem | undefined {
    if (!item.pearl || item.kind === "pearl") return undefined;
    const manifest = canonicalPath(item.pearl.manifest);
    return this.#observed.find(candidate => candidate.kind === "pearl" && candidate.scope === item.scope
      && candidate.source.connector === item.source.connector && canonicalPath(candidate.source.path) === manifest);
  }

  #bundleSnapshot(item: ConfigItem): FrozenFiles | undefined {
    const parent = this.#bundleParent(item);
    if (!parent) return undefined;
    const approved = this.approvedSnapshot(parent); if (!approved || this.installations().some(installed => installed.kind === "pearl" && installed.targetRoot === approved.root && installed.activation.mode === "disabled")) return undefined;
    const current = this.snapshot(item), prefix = path.relative(approved.root, current.root).split(path.sep).join("/");
    if (prefix && !validRelative(prefix)) return undefined;
    const selected = Object.fromEntries(Object.entries(current.files).map(([file]) => [file, approved.files[prefix ? `${prefix}/${file}` : file]]));
    return same(current.files, selected) ? current : undefined;
  }

  isApproved(item: ConfigItem): boolean {
    const key = identity(item);
    if (this.#withdrawn.has(key)) return false;
    if (!safeKinds.has(item.kind)) return true;
    try {
      const inspection = this.#inspections.get(key);
      // A deferred startup inspection cannot grant authority even if approval state changes.
      if (this.#deferredReviews && !inspection) return false;
      if (item.pearl) return this.#bundleSnapshot(item) !== undefined;
      const prior = this.#state().approvals[key];
      return this.canMutate() && prior !== undefined
        && (!inspection || (inspection.complete && inspection.scan.findingsHash === (prior.scan.inspectionFindingsHash ?? prior.scan.findingsHash)))
        && same(prior.snapshot, this.snapshot(item));
    } catch { return false; }
  }
  #text(hash: string | undefined): string | null {
    if (!hash) return null;
    const bytes = this.base.get(hash); if (!bytes) return "[Approved source content is unavailable]";
    const text = this.#redactor.redact(bytes.toString("utf8")).text;
    return text.length <= 100_000 ? text : `${text.slice(0, 99_900)}\n[Diff preview truncated; hashes cover full content]`;
  }
  changes(before: FrozenFiles | undefined, after: FrozenFiles): SafetyFileChange[] {
    return changedFiles(before, after).map((file) => ({ path: file, beforeMode: before?.files[file]?.mode ?? null, afterMode: after.files[file]?.mode ?? null, beforeSha256: before?.files[file]?.sha256 ?? null, afterSha256: after.files[file]?.sha256 ?? null, before: this.#text(before?.files[file]?.sha256), after: this.#text(after.files[file]?.sha256) }));
  }
  scan(files: Readonly<Record<string, Buffer>>): Promise<ConfigScan> { return scanAgentConfig({ files, redactor: this.#redactor, ...(this.#options.audit ? { audit: this.#options.audit } : {}) }); }
  async #inspect(item: ConfigItem): Promise<Inspection> {
    const state = this.#state(), key = identity(item), prior = state.approvals[key];
    let snapshot: FrozenFiles, scan: ConfigScan;
    try { snapshot = this.snapshot(item); if (changedFiles(prior?.snapshot, snapshot).length > 500) throw new Error("Configuration diff exceeds review limits."); scan = await scanAgentConfig({ files: frozenBytes(snapshot, this.base), redactor: this.#redactor, ...(this.#options.audit ? { audit: this.#options.audit } : {}) }); }
    catch { snapshot = { root: path.dirname(item.source.path), exists: false, files: {} }; const finding: ScanFinding = { id: "source-unavailable", category: "unavailable", severity: "block", file: path.basename(item.source.path), line: null, message: "The configuration source is unavailable, excluded, escaping its root, or exceeds inspection bounds.", hosts: [] }; scan = { hashes: {}, findings: [finding], findingsHash: fingerprint([finding]), scannedAt: new Date().toISOString(), complete: false, hosts: [] }; }
    const approved = item.pearl ? this.#bundleSnapshot(item) !== undefined && scan.complete : state.trusted && prior !== undefined && same(prior.snapshot, snapshot) && (prior.scan.inspectionFindingsHash ?? prior.scan.findingsHash) === scan.findingsHash && scan.complete;
    const reviewHash = fingerprint({ key, snapshot, findingsHash: scan.findingsHash, previous: prior?.snapshot ?? null });
    const review: SafetyReviewSummary = { id: item.id, kind: item.kind, scope: item.scope, source: item.source, reviewId: key, reviewHash, files: Object.fromEntries(Object.entries(snapshot.files).map(([file, value]) => [file, value.sha256])), findingsHash: scan.findingsHash, findings: scan.findings, status: approved ? "approved" : !state.trusted ? "untrusted" : prior ? "quarantined" : "unreviewed" };
    return { item, snapshot, previous: prior?.snapshot, scan, review, complete: scan.complete };
  }
  async filterSources(sources: readonly SourceLoad[], { deferUnapproved = false } = {}): Promise<readonly SourceLoad[]> {
    this.#observed = sources.flatMap((source) => source.items);
    const items = this.#observed.filter((item) => safeKinds.has(item.kind));
    for (const source of sources) for (const permission of source.permissions) if (!items.some((item) => item.kind === "permission" && item.source.path === permission.file)) items.push({ id: `permission:${source.origin}:${permission.file}`, kind: "permission", scope: source.scope, source: { connector: source.origin, path: permission.file }, data: {} });
    const seen = new Set(items.map(identity));
    const { approvals } = this.#state();
    for (const prior of Object.values(approvals)) if (!seen.has(identity(prior.item))) items.push(prior.item);
    const inspections = new Map<string, Inspection>();
    let deferred = false;
    for (const item of items) {
      const key = identity(item);
      if (deferUnapproved && !Object.hasOwn(approvals, key)) {
        const parent = this.#bundleParent(item);
        if (!parent || !Object.hasOwn(approvals, identity(parent))) {
          deferred = true;
          continue;
        }
      }
      inspections.set(key, await this.#inspect(item));
    }
    this.#inspections = inspections;
    this.#deferredReviews = deferred;
    this.#inspected = !deferred;
    return sources.map((source) => ({ ...source,
      items: source.items.filter((item) => this.isApproved(item)),
      permissions: source.permissions.map((permission) => {
        const item = items.find((item) => item.kind === "permission" && item.source.path === permission.file);
        return item && this.isApproved(item) ? permission : { scope: permission.scope, origin: permission.origin, file: permission.file, error: "Configuration permissions await review of their exact contents." };
      }),
      problems: [...source.problems, ...items.filter((item) => item.scope === source.scope && item.source.connector === source.origin && !this.isApproved(item)).map((item) => ({ file: item.source.path, path: "", message: "Configuration is quarantined until its exact source and scan findings are reviewed.", scope: item.scope, connector: item.source.connector }))],
    }));
  }
  trustReviewHash(): string { return fingerprint([...this.#inspections.values()].map((inspection) => [inspection.review.reviewId, inspection.review.reviewHash]).sort(([a], [b]) => String(a).localeCompare(String(b)))); }
  #verify(inspection: Inspection, hash: string, approval: SafetyApproval): void {
    if (inspection.review.reviewHash !== hash || !same(inspection.snapshot, this.snapshot(inspection.item))) throw new Error("The reviewed configuration changed; prepare a new review.");
    if (!inspection.complete) throw new Error("The configuration inspection is incomplete and cannot be overridden.");
    if (inspection.scan.findings.some((finding) => finding.severity === "block") && (!approval.overrideBlocks || !approval.reason?.trim())) throw new Error("Blocked scan findings require an explicit override and reason.");
  }
  async approveTrust(hash: string, approval: SafetyApproval = {}): Promise<void> {
    if (!this.#inspected) throw new Error("Inspect current configuration before approving workspace trust.");
    if (existsSync(path.join(this.dataDir, "pending-transaction.json"))) throw new Error("Interrupted configuration changes require recovery before trust approval.");
    if (hash !== this.trustReviewHash()) throw new Error("The workspace trust review is stale.");
    const state = this.#state();
    for (const inspection of this.#inspections.values()) { this.#verify(inspection, inspection.review.reviewHash, approval); state.approvals[inspection.review.reviewId] = { item: inspection.item, snapshot: inspection.snapshot, scan: inspection.scan, approvedAt: new Date().toISOString(), reason: approval.reason ?? null }; }
    state.trusted = true; this.#save(state); this.recordCoreWrite({ file: this.#options.workspace, reason: approval.reason ?? "Approved first-workspace configuration findings", beforeSha256: null, afterSha256: hash });
  }
  async approve(reviewId: string, hash: string, approval: SafetyApproval = {}): Promise<void> {
    if (!this.canMutate()) throw new Error("Review workspace trust before approving individual configuration.");
    const inspection = this.#inspections.get(reviewId); if (!inspection) throw new Error("No such configuration review.");
    this.#verify(inspection, hash, approval);
    this.adopt(inspection.item, inspection.snapshot, inspection.scan, approval.reason ?? "Approved exact configuration contents");
  }
  adopt(item: ConfigItem, snapshot: FrozenFiles, scan: ConfigScan, reason: string): void {
    if (!scan.complete || !same(snapshot, this.snapshot(item))) throw new Error("Approved configuration content changed before commit.");
    const state = this.#state(); state.approvals[identity(item)] = { item, snapshot, scan, approvedAt: new Date().toISOString(), reason }; this.#save(state); this.#withdrawn.delete(identity(item));
    this.recordCoreWrite({ file: item.source.path, reason, beforeSha256: null, afterSha256: fingerprint(snapshot) });
  }
  /** Withdraw host-owned package authority, including references retained by a running consumer. */
  withdraw(items: readonly ConfigItem[]): void {
    const state = this.#state();
    for (const item of items) { const key = identity(item); this.#withdrawn.add(key); delete state.approvals[key]; }
    this.#save(state);
    for (const item of items) this.#withdrawn.delete(identity(item));
  }
  async revert(reviewId: string, hash: string): Promise<void> {
    if (!this.canMutate()) throw new Error("Workspace trust is required before restoring configuration.");
    const inspection = this.#inspections.get(reviewId); if (!inspection || inspection.review.reviewHash !== hash || !same(inspection.snapshot, this.snapshot(inspection.item))) throw new Error("The reviewed configuration changed; prepare a new review.");
    const prior = this.#state().approvals[reviewId]; if (!prior) throw new Error("There is no approved configuration content to restore.");
    frozenBytes(prior.snapshot, this.base);
    const kind = configFileKind(inspection.item.source.path); if (kind) { const writable = prepareConfigWrite({ file: inspection.item.source.path, schema: kind.schema, inspectOnly: true }); if (!writable.ok) throw new Error(writable.message); }
    try { restoreFiles({ before: inspection.snapshot, after: prior.snapshot, base: this.base, roots: this.roots }); }
    catch (error) { restoreFiles({ before: prior.snapshot, after: inspection.snapshot, base: this.base, roots: this.roots }); throw error; }
    this.recordCoreWrite({ file: inspection.item.source.path, reason: "Restored exact approved configuration", beforeSha256: fingerprint(inspection.snapshot), afterSha256: fingerprint(prior.snapshot) });
  }
  recordCoreWrite(input: { readonly file: string; readonly reason: string; readonly beforeSha256: string | null; readonly afterSha256: string | null }): void {
    const file = path.join(this.dataDir, "write-journal.jsonl");
    appendFileSync(file, JSON.stringify({ ...input, reason: this.#redactor.redact(input.reason).text, at: new Date().toISOString() }) + "\n", { mode: 0o600 }); chmodSync(file, 0o600);
  }
  /** Internal transaction checkpoints. Restores authority metadata, never model-authored state. */
  stateSnapshot(): string { return JSON.stringify(this.#state()); }
  restoreStateSnapshot(text: string): void { const parsed = JSON.parse(text) as SafetyState; if (parsed.version !== 1 || typeof parsed.trusted !== "boolean" || !parsed.approvals || !parsed.installations) throw new Error("Invalid safety state checkpoint."); this.#save(parsed); }
  rememberInstallation(record: InstalledConfig): void { const state = this.#state(); state.installations[record.id] = record; this.#save(state); }
}
