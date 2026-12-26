import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { chmodSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { canonicalPath } from "@mermaide/policy";
import { BaseStore, lockEntriesText, readLock, sha256, writeLockEntries, type LockEntry, type LockFile } from "./lock.ts";
import { writeAtomic } from "./atomic.ts";
import { prepareConfigWrite, upgradeConfig } from "./migrations/index.ts";
import type { ConfigItem, ConfigKind, ConfigScope } from "./model.ts";
import type { ConfigActivation, ConfigInstallSource, InstalledConfig, LockedConfigVersion, SafetyGate, SafetyFileChange } from "./safety.ts";
import { scanAgentConfig, type ConfigScan, type ScanFinding } from "./safety-scanner.ts";
import { configFileKind, contained, fingerprint, frozenBytes, privateWrite, restoreFiles, snapshotFiles, validRelative, type FrozenFiles } from "./safety-files.ts";

export interface PrepareConfigPlan {
  readonly operation: "install" | "update" | "activate" | "restore" | "export";
  readonly entryFile?: string;
  readonly modes?: Readonly<Record<string, number>>;
  readonly id: string; readonly kind: Exclude<ConfigKind, "spec">; readonly scope: ConfigScope; readonly targetRoot: string;
  readonly source: ConfigInstallSource; readonly files: Readonly<Record<string, string | Buffer | null>>; readonly activation: ConfigActivation; readonly sourceIdentity: string;
  readonly ownedTree?: boolean; readonly mermaideRoot?: string; readonly conflicts?: readonly string[]; readonly missingTools?: readonly string[]; readonly replaceManual?: boolean; readonly findings?: readonly ScanFinding[];
}
export interface ReviewedConfigPlan {
  readonly planId: string; readonly approvalHash: string; readonly operation: PrepareConfigPlan["operation"]; readonly id: string; readonly kind: PrepareConfigPlan["kind"]; readonly scope: ConfigScope;
  readonly entryFile?: string;
  readonly targetRoot: string; readonly mermaideRoot: string; readonly source: ConfigInstallSource; readonly sourceIdentity: string; readonly ownedTree: boolean;
  readonly beforeActivation: ConfigActivation | null; readonly activation: ConfigActivation; readonly changes: readonly SafetyFileChange[]; readonly conflicts: readonly string[]; readonly missingTools: readonly string[]; readonly scan: ConfigScan; readonly canApply: boolean;
  readonly before: FrozenFiles; readonly after: FrozenFiles; readonly beforeLockHash: string | null;
}
export interface ApplyConfigPlan { readonly planId: string; readonly approvalHash: string; readonly currentSourceIdentity: string; readonly reviewed: true; readonly resolveConflicts?: boolean; readonly overrideBlocks?: boolean; readonly reason?: string }
interface PendingWrite { readonly version: 1; readonly phase: "applying" | "committed"; readonly id: string; readonly before: FrozenFiles; readonly after: FrozenFiles; readonly ownedTree: boolean; readonly lockFile: string; readonly beforeLockHash: string | null; readonly afterLockHash: string; readonly safetyHash: string; readonly processLock: string; readonly ownerPid: number; readonly ownerToken: string }
const HASH = /^[a-f0-9]{64}$/;
const pendingFile = (dataDir: string) => path.join(dataDir, "pending-transaction.json");
const json = (file: string): unknown => { if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) throw new Error("Transaction metadata is unavailable."); return JSON.parse(readFileSync(file, "utf8")); };
const same = isDeepStrictEqual;
function durableWrite(file: string, value: unknown): void {
  privateWrite(file, JSON.stringify(value) + "\n");
  const descriptor = openSync(file, constants.O_WRONLY | constants.O_NOFOLLOW); try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
  if (process.platform !== "win32") { const directory = openSync(path.dirname(file), constants.O_RDONLY); try { fsyncSync(directory); } finally { closeSync(directory); } }
}
function lockHash(file: string): string | null { if (!existsSync(file)) return null; if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) throw new Error("The lockfile is not a regular file."); return sha256(readFileSync(file)); }
function checkVersion(file: string): void { const kind = configFileKind(file); if (kind) { const checked = prepareConfigWrite({ file, schema: kind.schema, inspectOnly: true }); if (!checked.ok) throw new Error(checked.message); } }

function planLockEntry(plan: ReviewedConfigPlan): LockEntry { return { id: `reviewed:${plan.id}`, kind: plan.kind === "skill" || plan.kind === "pearl" ? plan.kind : "sync", source: JSON.stringify(plan.source), ...(plan.source.revision === null ? {} : { version: plan.source.revision }), files: Object.fromEntries(Object.entries(plan.after.files).map(([file, value]) => [file, value.sha256])), scannedAt: plan.scan.scannedAt, findingsHash: plan.scan.findingsHash }; }
function previewLock(root: string): LockFile {
  const file = path.join(root, "lock.json"); if (!existsSync(file)) return readLock(root);
  const text = readFileSync(file, "utf8"), upgraded = upgradeConfig({ schema: "lock", text, data: JSON.parse(text), name: "lock" });
  if (upgraded.status === "failed" || upgraded.status === "newer") throw new Error("The installation lock cannot be written by this version.");
  return upgraded.data as LockFile;
}
type GuardOwner = Pick<PendingWrite, "processLock" | "lockFile" | "ownerPid" | "ownerToken">;
const guardFile = (gate: SafetyGate, owner: GuardOwner) => path.join(gate.dataDir, "guards", `${owner.ownerToken}.json`);
function ownerAlive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch (error) { if (error instanceof Error && "code" in error && error.code === "ESRCH") return false; throw error; } }
function releaseOwnedLock(pending: GuardOwner): void {
  if (pending.processLock !== path.join(path.dirname(pending.lockFile), ".reviewed-write-lock")) throw new Error("Invalid transaction write guard.");
  if (!existsSync(pending.processLock)) return;
  if (!lstatSync(pending.processLock).isDirectory() || lstatSync(pending.processLock).isSymbolicLink()) throw new Error("The transaction write guard changed.");
  const ownerFile = path.join(pending.processLock, "owner.json");
  if (existsSync(ownerFile)) { const owner = json(ownerFile) as { token?: unknown }; if (owner.token !== pending.ownerToken) throw new Error("A different transaction owns the write guard."); }
  if (readdirSync(pending.processLock).some((name) => name !== "owner.json")) throw new Error("The transaction write guard contains unexpected files.");
  rmSync(pending.processLock, { recursive: true, force: true });
}

function recoverOrphanGuards(gate: SafetyGate): void {
  const directory = path.join(gate.dataDir, "guards"); if (!existsSync(directory)) return;
  if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) throw new Error("Transaction write guards are unavailable.");
  const names = readdirSync(directory); if (names.length > 1000) throw new Error("Too many interrupted transaction guards.");
  for (const name of names) {
    if (!/^[a-f0-9-]{36}\.json$/.test(name)) throw new Error("Invalid interrupted write guard.");
    const file = path.join(directory, name), owner = json(file) as GuardOwner;
    if (!Number.isSafeInteger(owner.ownerPid) || owner.ownerPid <= 0 || typeof owner.ownerToken !== "string" || name !== `${owner.ownerToken}.json` || typeof owner.lockFile !== "string" || path.basename(owner.lockFile) !== "lock.json" || !contained(gate.roots, owner.lockFile)) throw new Error("Invalid interrupted write guard.");
    if (ownerAlive(owner.ownerPid)) throw new Error("Another Core configuration transaction is still running.");
    releaseOwnedLock(owner); unlinkSync(file);
  }
}

/** Recover only the explicit transaction paths. Never traverse a foreign config root. */
export function recoverReviewedConfigTransaction(gate: SafetyGate): void {
  const file = pendingFile(gate.dataDir); if (!existsSync(file)) { recoverOrphanGuards(gate); return; }
  const pending = json(file) as PendingWrite;
  if (!Number.isSafeInteger(pending.ownerPid) || pending.ownerPid <= 0 || typeof pending.ownerToken !== "string" || !/^[a-f0-9-]{36}$/.test(pending.ownerToken) || !HASH.test(pending.afterLockHash) || (pending.beforeLockHash !== null && !HASH.test(pending.beforeLockHash)) || typeof pending.processLock !== "string" || pending.before.root !== pending.after.root || path.basename(pending.lockFile) !== "lock.json") throw new Error("Invalid interrupted configuration checkpoint.");
  if (pending.version !== 1 || !["applying", "committed"].includes(pending.phase) || !pending.before || !pending.after || !HASH.test(pending.safetyHash) || !contained(gate.roots, pending.before.root) || !contained(gate.roots, pending.lockFile)) throw new Error("Interrupted configuration transaction requires manual review.");
  if (pending.ownerPid !== process.pid && ownerAlive(pending.ownerPid)) throw new Error("Another Core configuration transaction is still running.");
  if (pending.phase === "committed") { releaseOwnedLock(pending); unlinkSync(file); if (existsSync(guardFile(gate, pending))) unlinkSync(guardFile(gate, pending)); recoverOrphanGuards(gate); return; }
  const state = gate.base.get(pending.safetyHash); if (!state) throw new Error("Configuration rollback authority snapshot is unavailable.");
  const beforeLock = pending.beforeLockHash ? gate.base.get(pending.beforeLockHash) : null;
  if (pending.beforeLockHash && !beforeLock) throw new Error("Configuration rollback lock content is unavailable.");
  frozenBytes(pending.before, gate.base);
  const paths = [...new Set([...Object.keys(pending.before.files), ...Object.keys(pending.after.files)])];
  const current = snapshotFiles({ root: pending.before.root, paths, roots: gate.roots, base: gate.base });
  for (const name of paths) {
    const currentFile = current.files[name], before = pending.before.files[name], after = pending.after.files[name];
    if (!same(currentFile, before) && !same(currentFile, after)) throw new Error("External configuration edits conflict with rollback; items remain quarantined.");
  }
  const currentLock = lockHash(pending.lockFile);
  if (currentLock !== pending.beforeLockHash && currentLock !== pending.afterLockHash) throw new Error("External lock edits conflict with rollback; items remain quarantined.");
  restoreFiles({ before: current, after: pending.before, base: gate.base, roots: gate.roots });
  const restored = snapshotFiles({ root: pending.before.root, paths, roots: gate.roots, base: gate.base });
  if (!same(restored.files, pending.before.files)) throw new Error("Configuration rollback validation failed; items remain quarantined.");
  if (beforeLock) writeAtomic(pending.lockFile, beforeLock); else if (existsSync(pending.lockFile)) unlinkSync(pending.lockFile);
  gate.restoreStateSnapshot(state.toString("utf8")); releaseOwnedLock(pending); unlinkSync(file); if (existsSync(guardFile(gate, pending))) unlinkSync(guardFile(gate, pending)); recoverOrphanGuards(gate);
}

export class ReviewedConfigTransactions {
  readonly #gate: SafetyGate; readonly #mermaideRoot: string; readonly #write: ((file: string, content: Buffer) => void) | undefined;
  constructor(options: { readonly gate: SafetyGate; readonly mermaideRoot: string; readonly write?: (file: string, content: Buffer) => void }) {
    this.#gate = options.gate; this.#mermaideRoot = canonicalPath(options.mermaideRoot); this.#write = options.write;
    recoverReviewedConfigTransaction(this.#gate);
  }
  get(planId: string): ReviewedConfigPlan {
    if (!HASH.test(planId)) throw new Error("No such reviewed configuration plan.");
    const plan = json(path.join(this.#gate.dataDir, "plans", `${planId}.json`)) as ReviewedConfigPlan;
    const { approvalHash, ...payload } = plan;
    if (plan.planId !== planId || fingerprint(payload) !== approvalHash) throw new Error("The reviewed configuration plan is corrupt.");
    return plan;
  }
  async prepare(input: PrepareConfigPlan): Promise<ReviewedConfigPlan> {
    const targetRoot = canonicalPath(input.targetRoot), mermaideRoot = canonicalPath(input.mermaideRoot ?? this.#mermaideRoot);
    if (!contained(this.#gate.roots, targetRoot) || !contained(this.#gate.roots, mermaideRoot)) throw new Error("Configuration plan leaves its admitted roots.");
    if (!["auto", "manual", "fileMatch", "always", "disabled"].includes(input.activation.mode) || input.activation.patterns.length > 100 || input.activation.patterns.some((pattern) => typeof pattern !== "string" || pattern.length > 1000)) throw new Error("Invalid skill activation metadata.");
    if (!input.id || !input.sourceIdentity || !HASH.test(input.source.sha256)) throw new Error("A reviewed plan requires exact source identity and hashes.");
    const paths = Object.keys(input.files).sort(); if (paths.length > 500 || paths.some((file) => !validRelative(file))) throw new Error("Configuration plan paths are invalid or exceed the preview limit.");
    const entryFile = input.kind === "skill" ? input.entryFile ?? "SKILL.md" : input.kind === "pearl" ? input.entryFile ?? "PEARL.md" : undefined;
    if (input.entryFile !== undefined && (input.kind === "skill" ? input.entryFile !== "SKILL.md" : input.kind !== "pearl" || !["PEARL.md", "plugin.json", ".claude-plugin/plugin.json"].includes(input.entryFile))) throw new Error("Unsupported or escaping primary manifest path.");
    if (input.modes && Object.entries(input.modes).some(([file, mode]) => !validRelative(file) || !Object.hasOwn(input.files, file) || input.files[file] === null || !Number.isSafeInteger(mode) || mode < 0 || mode > 0o777)) throw new Error("Requested file modes must contain only regular permission bits.");
    const ownedTree = input.ownedTree ?? true;
    const before = this.#gate.freeze(targetRoot, ownedTree ? undefined : paths);
    const lockFile = path.join(mermaideRoot, "lock.json"); checkVersion(lockFile); const beforeLockHash = lockHash(lockFile);
    const afterFiles: Record<string, { sha256: string; mode: number }> = {};
    for (const file of paths) {
      const value = input.files[file]; if (value === null) continue;
      const content = Buffer.isBuffer(value) ? value : Buffer.from(value!);
      if (content.length > 1_048_576) throw new Error("A configuration file exceeds the staged byte limit.");
      const requested = input.modes && Object.hasOwn(input.modes, file) ? input.modes[file] : undefined;
      const mode = requested ?? before.files[file]?.mode ?? (process.platform === "win32" ? 0o600 : 0o644);
      if (process.platform === "win32" && ![0o400, 0o500, 0o600, 0o700, 0o444, 0o666].includes(mode)) throw new Error("Unsupported Windows reviewed file mode.");
      Object.defineProperty(afterFiles, file, { value: { sha256: this.#gate.base.put(content), mode }, enumerable: true, writable: true, configurable: true });
    }
    const after: FrozenFiles = { root: targetRoot, exists: true, files: afterFiles };
    if (this.#gate.changes(before, after).length > 500) throw new Error("The configuration diff exceeds the review limit.");
    const contents = frozenBytes(after, this.#gate.base);
    const scanned = await this.#gate.scan(contents);
    const extra = input.findings ?? [];
    if (extra.length > 1000 || extra.some((finding) => !["info", "warn", "block"].includes(finding.severity) || !finding.id || finding.id.length > 200 || !finding.file || finding.file.length > 4096 || typeof finding.message !== "string" || finding.message.length > 10_000 || (finding.line !== null && (!Number.isSafeInteger(finding.line) || finding.line < 1)) || finding.hosts.length > 100)) throw new Error("Invalid staged compatibility findings.");
    const findings = [...scanned.findings, ...extra].sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || a.id.localeCompare(b.id));
    if (findings.length > 2000) throw new Error("The combined configuration findings exceed review limits.");
    const scan: ConfigScan = { ...scanned, findings, findingsHash: fingerprint(findings), inspectionFindingsHash: scanned.findingsHash, complete: scanned.complete && findings.length <= 1000, hosts: [...new Set(findings.flatMap((finding) => finding.hosts))].sort() };
    const installed = this.#gate.installed(input.id), conflicts = [...(input.conflicts ?? [])];
    if (!installed && Object.keys(before.files).length > 0 && !input.replaceManual) conflicts.push("Manually maintained target content requires a new plan with explicit replacement consent.");
    if (installed && !same(before, installed.versions.find((version) => version.id === installed.versionId)?.snapshot) && !input.replaceManual) conflicts.push("The installed target was manually modified; prepare a new plan with explicit replacement consent.");
    if (installed && input.operation === "update" && ["manual", "disabled"].includes(installed.activation.mode) && input.activation.mode !== installed.activation.mode) conflicts.push("Manual or disabled activation cannot change as a side effect of refresh; prepare an activation plan.");
    if (entryFile !== undefined && !after.files[entryFile]) throw new Error("An installed skill or pearl requires its primary instruction file.");
    const planId = fingerprint([randomUUID(), input.id]);
    const payload = { ...(entryFile === undefined ? {} : { entryFile }), planId, operation: input.operation, id: input.id, kind: input.kind, scope: input.scope, targetRoot, mermaideRoot, source: input.source, sourceIdentity: input.sourceIdentity, ownedTree, beforeActivation: installed?.activation ?? null, activation: input.activation, changes: this.#gate.changes(before, after), conflicts, missingTools: [...(input.missingTools ?? [])], scan, canApply: scan.complete && conflicts.length === 0, before, after, beforeLockHash };
    const plan: ReviewedConfigPlan = { ...payload, approvalHash: fingerprint(payload) };
    privateWrite(path.join(this.#gate.dataDir, "plans", `${planId}.json`), JSON.stringify(plan) + "\n"); return plan;
  }
  async prepareRestore(input: { readonly id: string; readonly versionId: string }): Promise<ReviewedConfigPlan> {
    const installed = this.#gate.installed(input.id), version = installed?.versions.find((candidate) => candidate.id === input.versionId);
    if (!installed || !version) throw new Error("No such approved locked configuration version.");
    const files = frozenBytes(version.snapshot, this.#gate.base);
    const entryFile = installed.kind === "pearl" ? (version.snapshot.files["PEARL.md"] ? "PEARL.md" : version.snapshot.files["plugin.json"] ? "plugin.json" : ".claude-plugin/plugin.json") : "SKILL.md";
    const modes = Object.fromEntries(Object.entries(version.snapshot.files).map(([file, value]) => [file, value.mode]));
    return this.prepare({ entryFile, modes, operation: "restore", id: installed.id, kind: installed.kind, scope: installed.scope ?? (contained([this.#mermaideRoot], installed.targetRoot) ? "workspace" : "user"), mermaideRoot: installed.mermaideRoot ?? this.#mermaideRoot, targetRoot: installed.targetRoot, source: version.source, files, activation: version.activation, sourceIdentity: `restore:${version.id}`, replaceManual: true });
  }
  async apply(input: ApplyConfigPlan): Promise<{ readonly applied: true; readonly planId: string; readonly installation: InstalledConfig | null }> {
    const plan = this.get(input.planId);
    if (!this.#gate.canMutate()) throw new Error("Workspace configuration trust is required before applying changes.");
    if (input.reviewed !== true || input.approvalHash !== plan.approvalHash) throw new Error("Approval does not match the reviewed configuration plan.");
    if (input.currentSourceIdentity !== plan.sourceIdentity) throw new Error("The reviewed source changed; prepare a new plan.");
    if (plan.conflicts.length) throw new Error("Unresolved manual or source conflicts require a new reviewed plan.");
    if (!plan.scan.complete) throw new Error("The staged configuration scan is incomplete.");
    if (plan.scan.findings.some((finding) => finding.severity === "block") && (!input.overrideBlocks || !input.reason?.trim())) throw new Error("Blocked findings require an explicit override and reason.");
    frozenBytes(plan.after, this.#gate.base); frozenBytes(plan.before, this.#gate.base);
    const lockFile = path.join(plan.mermaideRoot, "lock.json"); checkVersion(lockFile);
    if (lockHash(lockFile) !== plan.beforeLockHash) throw new Error("The installation lock changed after review.");
    const current = this.#gate.freeze(plan.targetRoot, plan.ownedTree ? undefined : [...new Set([...Object.keys(plan.before.files), ...Object.keys(plan.after.files)])]);
    if (!same(current, plan.before)) throw new Error("The installed target changed after review.");
    for (const relative of Object.keys(plan.before.files)) checkVersion(path.join(plan.targetRoot, relative));
    const processLock = path.join(plan.mermaideRoot, ".reviewed-write-lock"); mkdirSync(plan.mermaideRoot, { recursive: true });
    const safetyText = this.#gate.stateSnapshot(), safetyHash = this.#gate.base.put(Buffer.from(safetyText));
    if (plan.beforeLockHash) this.#gate.base.put(readFileSync(lockFile));
    const ownerToken = randomUUID();
    const afterLockHash = sha256(lockEntriesText({ current: previewLock(plan.mermaideRoot), replaces: (entry) => entry.id === `reviewed:${plan.id}`, entries: [planLockEntry(plan)] }));
    const pending: PendingWrite = { version: 1, phase: "applying", id: plan.planId, before: plan.before, after: plan.after, ownedTree: plan.ownedTree, lockFile, beforeLockHash: plan.beforeLockHash, afterLockHash, safetyHash, processLock, ownerPid: process.pid, ownerToken };
    let installation: InstalledConfig | null = null;
    const ownerFile = guardFile(this.#gate, pending); durableWrite(ownerFile, { processLock, lockFile, ownerPid: process.pid, ownerToken });
    try { mkdirSync(processLock); } catch { unlinkSync(ownerFile); throw new Error("Another Core configuration transaction is in progress."); }
    try {
      privateWrite(path.join(processLock, "owner.json"), JSON.stringify({ pid: process.pid, token: ownerToken }));
      durableWrite(pendingFile(this.#gate.dataDir), pending);
      // Recheck after taking the shared lock, before the first target mutation.
      if (lockHash(lockFile) !== plan.beforeLockHash || !same(this.#gate.freeze(plan.targetRoot, plan.ownedTree ? undefined : [...new Set([...Object.keys(plan.before.files), ...Object.keys(plan.after.files)])]), plan.before)) throw new Error("Configuration inputs changed while acquiring the write guard.");
      restoreFiles({ before: plan.before, after: plan.after, base: this.#gate.base, roots: this.#gate.roots, ...(this.#write ? { write: this.#write } : {}) });
      writeLockEntries({ mermaideRoot: plan.mermaideRoot, replaces: (entry) => entry.id === `reviewed:${plan.id}`, entries: [planLockEntry(plan)] });
      if (plan.kind === "skill" || plan.kind === "pearl") {
        const at = new Date().toISOString(), versionId = fingerprint({ source: plan.source, activation: plan.activation, snapshot: plan.after });
        const version: LockedConfigVersion = { id: versionId, source: plan.source, activation: plan.activation, snapshot: plan.after, scan: plan.scan, at };
        const prior = this.#gate.installed(plan.id);
        installation = { id: plan.id, kind: plan.kind, targetRoot: plan.targetRoot, scope: plan.scope, mermaideRoot: plan.mermaideRoot, source: plan.source, activation: plan.activation, versionId, versions: [...(prior?.versions.filter((candidate) => candidate.id !== versionId) ?? []), version] };
        const item: ConfigItem = { id: `${plan.kind}:${path.basename(plan.targetRoot)}`, kind: plan.kind, scope: plan.scope, source: { connector: "mermaide", path: path.join(plan.targetRoot, plan.entryFile ?? (plan.kind === "skill" ? "SKILL.md" : "PEARL.md")) }, data: {} };
        this.#gate.adopt(item, plan.after, plan.scan, input.reason ?? "Applied reviewed configuration plan"); this.#gate.rememberInstallation(installation);
      }
      this.#gate.recordCoreWrite({ file: plan.targetRoot, reason: input.reason ?? "Applied reviewed configuration plan", beforeSha256: fingerprint(plan.before), afterSha256: fingerprint(plan.after) });
      durableWrite(pendingFile(this.#gate.dataDir), { ...pending, phase: "committed" }); unlinkSync(pendingFile(this.#gate.dataDir));
      return { applied: true, planId: plan.planId, installation };
    } catch (error) {
      try { recoverReviewedConfigTransaction(this.#gate); } catch { throw new Error("Configuration apply failed and rollback requires review; changed items remain quarantined."); }
      throw error;
    } finally { releaseOwnedLock(pending); if (existsSync(ownerFile)) unlinkSync(ownerFile); }
  }
}
