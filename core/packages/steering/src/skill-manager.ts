import type { PearlManager } from "./pearl-manager.ts";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { assessImportedSkill, builtInConnectors, checkText, ConfigRequestError, ReviewedConfigTransactions, splitFrontMatter, type ConfigItem, type ConfigService, type SafetyGate, type SafetyReview, type ReviewedConfigPlan } from "@mermaide/config";
import { ApplySkillUpdateResult, SkillInventory, SkillUpdatePlan, type ApplySkillUpdate, type PrepareSkillUpdate, type SkillActivation, type SkillRecord, type SkillSafetyReview, type SkillSource, type SkillSourceRequest } from "@mermaide/protocol";
import { SkillEngine, skillKey, type SkillEntry } from "./skills.ts";
import { loadSkillSource, type SkillSourceOptions } from "./skill-sources.ts";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const reviewView = (review: SafetyReview): SkillSafetyReview => ({ ...review, changes: [...review.changes].slice(0, 500), findings: [...review.findings].slice(0, 1999).map((finding) => ({ ...finding, hosts: [...finding.hosts] })), ...(review.changes.length > 500 || review.findings.length > 1999 ? { findings: [{ id: hash(review.reviewHash), category: "unavailable", severity: "block", file: review.source.path, line: null, message: "This review exceeds the bounded preview. Reduce the active configuration before approving it.", hosts: [] }] } : {}) });
const findings = (reviews: readonly SafetyReview[]) => reviews.flatMap((review) => review.findings.map((finding) => ({ ...finding, hosts: [...finding.hosts] })));
const manual: SkillActivation = { mode: "manual", patterns: [], reason: null };
interface StoredPlan {
  readonly view: SkillUpdatePlan;
  readonly backend?: ReviewedConfigPlan;
  readonly request?: SkillSourceRequest;
  readonly export?: { readonly connector: string; readonly scope: "workspace" | "user"; readonly key: string | null };
  readonly review?: { readonly id: string; readonly hash: string; readonly operation: "review" | "revert" };
  readonly expiresAt: number;
}
export interface SkillManagerOptions extends SkillSourceOptions {
  readonly pearls?: PearlManager;
  readonly workspace: string;
  readonly home: string;
  readonly config: ConfigService;
  readonly gate: SafetyGate;
  readonly runtime: SkillEngine;
  readonly availableTools: () => readonly string[];
  readonly redact: (text: string) => string;
  readonly suggestions?: () => Pick<SkillInventory, "stack" | "suggestions">;
  readonly changed?: () => void;
}

/** The API, inventory, runtime and transaction layer share one exact-content approval authority. */
export class SkillManager {
  readonly #options: SkillManagerOptions;
  readonly #transactions: ReviewedConfigTransactions;
  readonly #plans = new Map<string, StoredPlan>();
  constructor(options: SkillManagerOptions) {
    this.#options = options;
    this.#transactions = new ReviewedConfigTransactions({ gate: options.gate, mermaideRoot: options.config.roots.workspace });
  }
  #source(entry: SkillEntry): SkillSource {
    const installed = this.#options.gate.installed(entry.key);
    return installed?.source ?? { kind: entry.item.source.connector === "mermaide" ? "mermaide" : "connector", location: path.dirname(entry.item.source.path), ref: null, revision: entry.version, sha256: entry.sha256 };
  }
  #copy(entry: SkillEntry): SkillRecord["shadows"][number] {
    return { key: entry.key, source: this.#source(entry), activation: entry.activation, version: entry.version, status: !entry.approved ? "quarantined" : entry.conflict ? "conflict" : entry.shadowed ? "shadowed" : entry.activation.mode === "disabled" ? "disabled" : entry.activation.mode === "manual" ? "manual" : "active" };
  }
  #trustReview(inspected = this.#options.gate.reviews()): SkillSafetyReview {
    const gate = this.#options.gate, reviews = inspected.map(reviewView);
    return reviewView({ id: "workspace-trust", kind: "workspace", scope: "workspace", source: { connector: "mermaide", path: this.#options.workspace }, reviewId: "workspace-trust", reviewHash: gate.trustReviewHash(), files: Object.fromEntries(reviews.flatMap((review) => Object.entries(review.files).map(([file, value]) => [`${review.source.path}:${file}`, value]))), findingsHash: hash(reviews.map((review) => review.findingsHash)), findings: findings(reviews), status: "untrusted", changes: reviews.flatMap((review) => review.changes.map((change) => ({ ...change, path: `${review.source.path}:${change.path}` }))) });
  }
  async inventory(): Promise<SkillInventory> {
    await this.#options.config.compile();
    const entries = this.#options.runtime.entries(), gate = this.#options.gate, reviews = gate.reviews();
    const skills = entries.map((entry): SkillRecord => ({ ...this.#copy(entry), name: entry.name, description: entry.description, scope: entry.item.source.path.split(path.sep).includes("pearls") ? "pearl" : entry.item.scope, findings: [...(gate.installed(entry.key)?.versions.find((version) => version.id === gate.installed(entry.key)?.versionId)?.scan.findings ?? []), ...reviews.filter((review) => review.source.path === entry.item.source.path).flatMap((review) => review.findings)].slice(0, 2000).map((finding) => ({ ...finding, hosts: [...finding.hosts] })), missingTools: [...entry.missingTools], warnings: [...entry.warnings], shadows: entries.filter((other) => other.name === entry.name && other.key !== entry.key).slice(0, 200).map((other) => this.#copy(other)) }));
    return SkillInventory.parse({ ...(this.#options.pearls ? { pearls: await this.#options.pearls.inventory(), pearlRegistry: this.#options.pearls.registry() } : {}), skills, ...(this.#options.suggestions?.() ?? { stack: [], suggestions: [] }), reviews: gate.workspaceTrusted ? reviews.map(reviewView) : [this.#trustReview(reviews), ...reviews.map(reviewView)], workspaceTrusted: gate.workspaceTrusted, externalAgentNotice: "External agents keep their own credentials and network settings. Their provider terms and quotas still apply. Import and export only copy reviewed configuration; they never transfer login credentials or provider access." });
  }
  #remember(plan: StoredPlan): SkillUpdatePlan {
    for (const [id, prior] of this.#plans) if (prior.expiresAt < Date.now()) this.#plans.delete(id);
    if (this.#plans.size >= 100) this.#plans.delete(this.#plans.keys().next().value!);
    this.#plans.set(plan.view.id, structuredClone(plan));
    return structuredClone(plan.view);
  }
  plan(id: string): SkillUpdatePlan {
    if (!this.#plans.has(id) && this.#options.pearls) return this.#options.pearls.plan(id);
    const stored = this.#plans.get(id);
    if (!stored || stored.expiresAt < Date.now()) throw new ConfigRequestError("not_found", "This skill plan expired or does not exist. Prepare a fresh review.");
    return structuredClone(stored.view);
  }
  #view(plan: ReviewedConfigPlan, operation: PrepareSkillUpdate["operation"], name: string, key: string | null): SkillUpdatePlan {
    const installed = key ? this.#options.gate.installed(key) : undefined;
    return SkillUpdatePlan.parse({ id: plan.planId, approvalHash: plan.approvalHash, operation, skillKey: key, name, source: plan.source, target: plan.targetRoot, beforeActivation: plan.beforeActivation, afterActivation: plan.activation, files: plan.changes, conflicts: plan.conflicts, missingTools: plan.missingTools, findings: plan.scan.findings, shadows: key ? this.#options.runtime.entries().filter((entry) => entry.name === name && entry.key !== key).slice(0, 200).map((entry) => this.#copy(entry)) : [], restoreVersions: (installed?.versions ?? []).map((version) => ({ id: version.id, revision: version.source.revision, sha256: version.source.sha256 })), canApply: plan.canApply });
  }
  async prepare(request: PrepareSkillUpdate): Promise<SkillUpdatePlan> {
    if (request.kind === "pearl" && !["review", "revert"].includes(request.operation)) {
      if (!this.#options.pearls) throw new ConfigRequestError("invalid_input", "Pearl updates are unavailable in this host.");
      return this.#options.pearls.prepare(request);
    }
    await this.#options.config.compile();
    const { gate, config, runtime } = this.#options;
    if (request.operation === "review" || request.operation === "revert") {
      const review = request.reviewId === "workspace-trust" ? this.#trustReview() : gate.reviews().map(reviewView).find((entry) => entry.reviewId === request.reviewId);
      if (!review) throw new ConfigRequestError("not_found", "This configuration review is no longer current.");
      if (request.operation === "revert" && review.reviewId === "workspace-trust") throw new ConfigRequestError("invalid_input", "Workspace trust has no configuration version to restore.");
      const id = randomUUID(), approvalHash = hash({ review, operation: request.operation });
      const view = SkillUpdatePlan.parse({ id, approvalHash, operation: request.operation, skillKey: null, name: review.id, source: { kind: "connector", location: review.source.path, ref: null, revision: null, sha256: hash(review.files) }, target: review.source.path, beforeActivation: null, afterActivation: manual, files: review.changes, conflicts: [], missingTools: [], findings: review.findings, shadows: [], restoreVersions: [], canApply: !review.findings.some((finding) => finding.category === "unavailable" && finding.severity === "block") });
      return this.#remember({ view, review: { id: review.reviewId, hash: review.reviewHash, operation: request.operation }, expiresAt: Date.now() + 900_000 });
    }
    if (!gate.workspaceTrusted) throw new ConfigRequestError("conflict", "Review and approve workspace configuration before installing or changing skills.");
    const current = request.key ? runtime.entries().find((entry) => entry.key === request.key) : undefined;
    const installed = request.key ? gate.installed(request.key) : undefined;
    if (request.key && !current && !installed) throw new ConfigRequestError("not_found", "No such skill source.");
    if (request.operation === "restore") {
      const backend = await this.#transactions.prepareRestore({ id: request.key!, versionId: request.restoreVersion! });
      return this.#remember({ view: this.#view(backend, "restore", current?.name ?? request.key!, request.key!), backend, expiresAt: Date.now() + 900_000 });
    }
    if (request.operation === "export") {
      const connector = builtInConnectors().find((entry) => entry.id === request.connector);
      if (!connector?.exportItems) throw new ConfigRequestError("invalid_input", "This connector cannot export reviewed configuration.");
      const scope = request.scope ?? "workspace", root = scope === "workspace" ? this.#options.workspace : this.#options.home;
      const items = (config.last?.effective ?? []).filter((item) => item.scope === scope && (!current || skillKey(item) === current.key));
      const exported = await connector.exportItems(items, root);
      if (!exported.files.length) throw new ConfigRequestError("invalid_input", "No compatible reviewed configuration can be exported to this connector.");
      const files = Object.fromEntries(exported.files.map((file) => [file.path, file.content]));
      const identity = hash({ items, files });
      const backend = await this.#transactions.prepare({ operation: "export", id: current?.key ?? `export:${connector.id}:${scope}`, kind: "instructions", scope, targetRoot: root, source: { kind: "connector", location: connector.id, ref: null, revision: null, sha256: hash(files) }, files, activation: manual, sourceIdentity: identity, ownedTree: false, mermaideRoot: config.roots[scope], conflicts: exported.unmapped.map((entry) => this.#options.redact(`Unmapped export: ${entry.reason}`)) });
      return this.#remember({ view: this.#view(backend, "export", current?.name ?? connector.id, current?.key ?? null), backend, export: { connector: connector.id, scope, key: current?.key ?? null }, expiresAt: Date.now() + 900_000 });
    }
    const sourceRequest = request.source ?? (request.operation === "activate" && current ? { kind: "folder" as const, location: path.dirname(current.item.source.path) } : installed && ["folder", "repository", "registry"].includes(installed.source.kind) ? { kind: installed.source.kind as SkillSourceRequest["kind"], location: installed.source.location, ...(installed.source.ref ? { ref: installed.source.ref } : {}), ...(installed.source.subpath ? { subpath: installed.source.subpath } : {}) } : undefined);
    if (!sourceRequest) throw new ConfigRequestError("invalid_input", "Choose the original folder or repository before updating an imported skill.");
    const prepared = await loadSkillSource(sourceRequest, this.#options);
    const checked = checkText(prepared.files["SKILL.md"]!, { source: "front-matter", schema: "skill", frontMatterRequired: true });
    if (!checked.ok) throw new ConfigRequestError("invalid_input", checked.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "));
    const data = checked.data as Record<string, unknown>, name = String(data.name);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new ConfigRequestError("invalid_input", "A skill name must be a safe lowercase folder name.");
    const assessment = assessImportedSkill({ frontMatter: data, body: splitFrontMatter(prepared.files["SKILL.md"]!).body, folder: name, availableTools: this.#options.availableTools(), installedSkills: runtime.entries().map((entry) => entry.name) });
    const scope = current?.item.scope ?? request.scope ?? "workspace";
    if (current && current.name !== name) throw new ConfigRequestError("conflict", "An update cannot rename an installed skill. Review it as a separate installation.");
    const targetRoot = installed?.targetRoot ?? path.join(config.roots[scope], "skills", name);
    const item: ConfigItem = { kind: "skill", id: `skill:${name}`, scope, source: { connector: "mermaide", path: path.join(targetRoot, "SKILL.md") }, data };
    const key = skillKey(item);
    const compatibilityFindings = assessment.warnings.map((warning) => ({ id: hash({ file: "SKILL.md", warning }), category: "audit" as const, severity: "warn" as const, file: "SKILL.md", line: null, message: this.#options.redact(`Skill compatibility (${warning.code}): ${warning.message}`), hosts: [] }));
    const requestedActivation = request.activation ?? installed?.activation ?? assessment.requestedActivation;
    let activation: SkillActivation = { ...requestedActivation, patterns: [...requestedActivation.patterns] };
    if (assessment.disabled) activation = { mode: "disabled", patterns: [], reason: assessment.reasons.join("; ") };
    const conflicts = assessment.disabled ? [...assessment.reasons] : [];
    const backend = await this.#transactions.prepare({ operation: request.operation, id: key, kind: "skill", scope, targetRoot, source: request.operation === "activate" && installed ? installed.source : prepared.source, files: prepared.files, activation, sourceIdentity: prepared.identity, mermaideRoot: config.roots[scope], findings: compatibilityFindings, conflicts, missingTools: [...assessment.missingTools], ...(request.replaceManual === undefined ? {} : { replaceManual: request.replaceManual }) });
    return this.#remember({ view: this.#view(backend, request.operation, name, key), backend, request: sourceRequest, expiresAt: Date.now() + 900_000 });
  }
  async apply(id: string, request: ApplySkillUpdate): Promise<ApplySkillUpdateResult> {
    if (!this.#plans.has(id) && this.#options.pearls) return this.#options.pearls.apply(id, request);
    this.plan(id);
    const stored = this.#plans.get(id)!;
    if (!request.reviewed || request.approvalHash !== stored.view.approvalHash) throw new ConfigRequestError("conflict", "The approval does not match this reviewed plan.");
    if (!stored.view.canApply) throw new ConfigRequestError("conflict", "This plan has unresolved conflicts or unsupported content. Prepare a corrected review.");
    const gate = this.#options.gate;
    if (stored.review) {
      await this.#options.config.compile();
      const approval = { overrideBlocks: request.overrideBlocks, ...(request.reason === undefined ? {} : { reason: request.reason }) };
      if (stored.review.id === "workspace-trust") await gate.approveTrust(stored.review.hash, approval);
      else if (stored.review.operation === "revert") await gate.revert(stored.review.id, stored.review.hash);
      else await gate.approve(stored.review.id, stored.review.hash, approval);
    } else if (stored.backend) {
      let currentSourceIdentity = stored.request ? (await loadSkillSource(stored.request, this.#options)).identity : stored.backend.sourceIdentity;
      if (stored.export) {
        await this.#options.config.compile();
        const selection = stored.export, connector = builtInConnectors().find((candidate) => candidate.id === selection.connector);
        const items = (this.#options.config.last?.effective ?? []).filter((item) => item.scope === selection.scope && (selection.key === null || skillKey(item) === selection.key));
        const root = selection.scope === "workspace" ? this.#options.workspace : this.#options.home;
        const exported = await connector?.exportItems?.(items, root);
        currentSourceIdentity = hash({ items, files: Object.fromEntries((exported?.files ?? []).map((file) => [file.path, file.content])) });
      }
      await this.#transactions.apply({ planId: stored.backend.planId, approvalHash: request.approvalHash, currentSourceIdentity, reviewed: true, resolveConflicts: request.resolveConflicts, overrideBlocks: request.overrideBlocks, ...(request.reason === undefined ? {} : { reason: request.reason }) });
    }
    this.#plans.delete(id);
    await this.#options.config.compile(); this.#options.changed?.();
    return ApplySkillUpdateResult.parse({ applied: true, message: stored.view.operation === "review" ? "The reviewed configuration is approved." : "The reviewed configuration change was applied.", planId: id, skillKey: stored.view.skillKey });
  }
}
