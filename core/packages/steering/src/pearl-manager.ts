import { canonicalPath } from "@mermaide/policy";
import { createHash } from "node:crypto";
import path from "node:path";
import { ConfigRequestError, parsePearlBundle, pearlNamespaceConflict, loadRegistryPearl, pearlRegistry, ReviewedConfigTransactions, type ConfigItem, type ConfigService, type PearlBundle, type ReviewedConfigPlan, type SafetyGate } from "@mermaide/config";
import { ApplySkillUpdateResult, PearlRecord, SkillUpdatePlan, type ApplySkillUpdate, type PearlPreview, type PrepareSkillUpdate, type SkillActivation, type SkillSourceRequest } from "@mermaide/protocol";
import { loadPearlSource, type PearlSourceOptions } from "./skill-sources.ts";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const manual: SkillActivation = { mode: "manual", patterns: [], reason: null };
const bundleRoot = (item: ConfigItem) => path.basename(path.dirname(item.source.path)) === ".claude-plugin" ? path.dirname(path.dirname(item.source.path)) : path.dirname(item.source.path);
const key = (item: ConfigItem) => hash([item.scope, "pearl", bundleRoot(item)]);
interface Stored { view: SkillUpdatePlan; backend: ReviewedConfigPlan; request?: SkillSourceRequest; expiresAt: number }
export interface PearlManagerOptions extends PearlSourceOptions {
  readonly workspace: string; readonly home: string; readonly config: ConfigService; readonly gate: SafetyGate;
  readonly redact: (text: string) => string; readonly changed?: () => void;
}

/** Pearl operations share the reviewed-config API, transaction and exact approval authority. */
export class PearlManager {
  readonly #options: PearlManagerOptions;
  readonly #transactions: ReviewedConfigTransactions;
  readonly #plans = new Map<string, Stored>();
  constructor(options: PearlManagerOptions) { this.#options = options; this.#transactions = new ReviewedConfigTransactions({ gate: options.gate, mermaideRoot: options.config.roots.workspace }); }
  registry() { return pearlRegistry.map(entry => ({ ...entry, source: { kind: "registry" as const, location: entry.id, ref: entry.version } })); }
  #source(request: SkillSourceRequest) { return loadPearlSource(request, { ...this.#options, registry: this.#options.registry ?? loadRegistryPearl }); }
  #preview(bundle: PearlBundle): PearlPreview {
    const clean = this.#options.redact;
    return { format: bundle.format, manifest: bundle.manifestPath, commands: bundle.commands.map(command => ({ ...command, command: clean(command.command), args: command.args.map(clean) })), permissions: bundle.permissions.map(permission => ({ ...permission, target: clean(permission.target) })), servers: bundle.servers.map(server => ({ name: server.name, configuration: clean(JSON.stringify({ ...server.config, ...(server.cwd ? { cwd: server.cwd } : {}), sandbox: server.config.command !== undefined ? true : server.config.sandbox }, null, 2)) })), steering: bundle.steering.map(resource => resource.path), skills: bundle.skills.map(resource => resource.path), hooks: bundle.hooks.map(resource => resource.path) };
  }
  async inventory(): Promise<PearlRecord[]> {
    const { gate, config } = this.#options;
    const items = gate.observedItems().filter(item => item.kind === "pearl");
    const reviews = gate.reviewSummaries();
    const namespace = (item: ConfigItem) => ({ name: item.id.slice(6), servers: (item.data as PearlBundle).servers.filter(server => server.config.disabled !== true).map(server => server.name) });
    const peers = (config.last?.effective ?? []).filter(item => item.kind === "pearl" && gate.installed(key(item))?.activation.mode !== "disabled").map(namespace);
    return items.map(item => {
      const id = key(item), installed = gate.installed(id), bundle = item.data as PearlBundle, activation = installed?.activation ?? manual;
      const review = reviews.find(review => review.kind === "pearl" && review.source.path === item.source.path);
      const shadowed = config.last?.items.find(candidate => candidate.kind === "pearl" && candidate.scope === item.scope && candidate.source.path === item.source.path)?.overriddenBy !== undefined;
      const namespaceReason = pearlNamespaceConflict(namespace(item), peers, (config.last?.mcpServers ?? []).map(server => server.name));
      const namespaceFindings = namespaceReason && activation.mode !== "disabled" && !shadowed ? [{ id: hash(namespaceReason), category: "audit" as const, severity: "block" as const, file: bundle.manifestPath, line: null, message: namespaceReason, hosts: [] }] : [];
      const source = installed?.source ?? { kind: "mermaide" as const, location: bundleRoot(item), ref: null, revision: bundle.version, sha256: hash(gate.snapshot(item).files) };
      return PearlRecord.parse({ key: id, name: item.id.slice(6), description: this.#options.redact(bundle.description), scope: item.scope, format: bundle.format, keywords: bundle.keywords.map(this.#options.redact), source, activation, version: bundle.version, status: !gate.isApproved(item) ? "quarantined" : shadowed ? "shadowed" : activation.mode === "disabled" ? "disabled" : namespaceReason ? "conflict" : "manual", components: this.#preview(bundle), findings: [...(review?.findings ?? []), ...bundle.findings, ...namespaceFindings].map(finding => ({ ...finding, message: this.#options.redact(finding.message), hosts: [...finding.hosts] })) });
    });
  }
  plan(id: string): SkillUpdatePlan {
    const stored = this.#plans.get(id); if (!stored || stored.expiresAt < Date.now()) throw new ConfigRequestError("not_found", "This Pearl plan expired or does not exist. Prepare a fresh review."); return structuredClone(stored.view);
  }
  #remember(backend: ReviewedConfigPlan, request?: SkillSourceRequest): SkillUpdatePlan {
    const bytes = Object.fromEntries(Object.entries(backend.after.files).map(([file, version]) => { const content = this.#options.gate.base.get(version.sha256); if (!content) throw new Error("Approved restore content is unavailable."); return [file, content]; }));
    const bundle = parsePearlBundle(bytes, { root: backend.targetRoot, dataRoot: path.join(backend.mermaideRoot, "data/pearls", path.basename(backend.targetRoot)), workspace: this.#options.workspace });
    const versions = this.#options.gate.installed(backend.id)?.versions ?? [];
    const view = SkillUpdatePlan.parse({ kind: "pearl", pearl: this.#preview(bundle), id: backend.planId, approvalHash: backend.approvalHash, operation: backend.operation, skillKey: backend.id, name: bundle.displayName, source: backend.source, target: backend.targetRoot, beforeActivation: backend.beforeActivation, afterActivation: backend.activation, files: backend.changes, conflicts: backend.conflicts, missingTools: [], findings: backend.scan.findings, shadows: [], restoreVersions: versions.map(version => ({ id: version.id, revision: version.source.revision, sha256: version.source.sha256 })), canApply: backend.canApply });
    for (const [id, stored] of this.#plans) if (stored.expiresAt < Date.now()) this.#plans.delete(id);
    if (this.#plans.size >= 100) this.#plans.delete(this.#plans.keys().next().value!);
    this.#plans.set(view.id, { view, backend, ...(request ? { request } : {}), expiresAt: Date.now() + 900_000 }); return structuredClone(view);
  }
  async prepare(request: PrepareSkillUpdate): Promise<SkillUpdatePlan> {
    const { gate, config } = this.#options; await config.compile();
    if (!gate.workspaceTrusted) throw new ConfigRequestError("conflict", "Review workspace configuration before installing or changing Pearls.");
    if (request.operation !== "install" && request.operation !== "update" && request.operation !== "activate" && request.operation !== "restore") throw new ConfigRequestError("invalid_input", "Unsupported Pearl operation.");
    const current = request.key ? gate.observedItems().find(item => item.kind === "pearl" && key(item) === request.key) : undefined;
    const installed = request.key ? gate.installed(request.key) : undefined;
    if (request.operation !== "install" && !current && !installed) throw new ConfigRequestError("not_found", "No such installed Pearl source.");
    if (request.operation === "restore") return this.#remember(await this.#transactions.prepareRestore({ id: request.key!, versionId: request.restoreVersion! }));
    let sourceRequest = request.source ?? (installed && ["folder", "repository", "registry"].includes(installed.source.kind) ? { kind: installed.source.kind as SkillSourceRequest["kind"], location: installed.source.location, ...(installed.source.ref ? { ref: installed.source.ref } : {}), ...(installed.source.subpath ? { subpath: installed.source.subpath } : {}) } : current ? { kind: "folder" as const, location: bundleRoot(current) } : undefined);
    // Enable/disable is an offline transaction over the installed original bytes.
    if (request.operation === "activate") sourceRequest = { kind: "folder", location: installed?.targetRoot ?? bundleRoot(current!) };
    if (!sourceRequest) throw new ConfigRequestError("invalid_input", "Choose the original Pearl source.");
    const prepared = await this.#source(sourceRequest), scope = current?.scope ?? installed?.scope ?? request.scope ?? "workspace";
    const preliminaryRoot = path.join(config.roots[scope], "pearls", "preview");
    const metadata = parsePearlBundle(prepared.files, { root: preliminaryRoot, dataRoot: path.join(config.roots[scope], "data/pearls/preview"), workspace: this.#options.workspace });
    if (!/^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/.test(metadata.name) || metadata.name.includes("..")) throw new ConfigRequestError("invalid_input", "An installed Pearl needs a safe lowercase folder name of at most 64 characters.");
    const targetRoot = installed?.targetRoot ?? (current ? bundleRoot(current) : path.join(config.roots[scope], "pearls", metadata.name));
    if (canonicalPath(targetRoot) !== path.resolve(targetRoot)) throw new ConfigRequestError("conflict", "A Pearl destination cannot redirect through directory links.");
    if (current && (current.data as PearlBundle).name !== metadata.name) throw new ConfigRequestError("conflict", "A Pearl update cannot rename the original bundle. Install it separately.");
    const bundle = parsePearlBundle(prepared.files, { root: targetRoot, dataRoot: path.join(config.roots[scope], "data/pearls", path.basename(targetRoot)), workspace: this.#options.workspace });
    const item: ConfigItem = { kind: "pearl", id: `pearl:${path.basename(targetRoot)}`, scope, source: { connector: "mermaide", path: path.join(targetRoot, bundle.manifestPath) }, data: bundle };
    const activation = request.activation ?? installed?.activation ?? manual;
    if (!["manual", "disabled"].includes(activation.mode) || activation.patterns.length) throw new ConfigRequestError("invalid_input", "Pearls use explicit session activation. Choose manual or disabled.");
    const backend = await this.#transactions.prepare({ operation: request.operation, id: request.key ?? key(item), kind: "pearl", scope, targetRoot, mermaideRoot: config.roots[scope], entryFile: bundle.manifestPath, modes: prepared.modes, files: prepared.files, source: request.operation === "activate" && installed ? installed.source : prepared.source, sourceIdentity: prepared.identity, activation, findings: bundle.findings, ...(request.replaceManual === undefined ? {} : { replaceManual: request.replaceManual }) });
    return this.#remember(backend, sourceRequest);
  }
  async apply(id: string, request: ApplySkillUpdate): Promise<ApplySkillUpdateResult> {
    const view = this.plan(id), stored = this.#plans.get(id)!;
    if (request.approvalHash !== view.approvalHash || !request.reviewed || !view.canApply) throw new ConfigRequestError("conflict", "The approval does not match this applicable Pearl plan.");
    const identity = stored.request ? (await this.#source(stored.request)).identity : stored.backend.sourceIdentity;
    await this.#transactions.apply({ planId: stored.backend.planId, approvalHash: request.approvalHash, currentSourceIdentity: identity, reviewed: true, resolveConflicts: request.resolveConflicts, overrideBlocks: request.overrideBlocks, ...(request.reason ? { reason: request.reason } : {}) });
    this.#plans.delete(id); await this.#options.config.compile(); this.#options.changed?.();
    return ApplySkillUpdateResult.parse({ applied: true, message: "The reviewed Pearl change was applied. MCP servers activate only when requested in a session.", planId: id, skillKey: view.skillKey });
  }
}
