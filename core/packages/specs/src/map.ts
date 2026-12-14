import { SpecMapQuery, type SpecMapEdge, type SpecMapNode, type SpecMapSnapshot, type SpecMapSource, type SpecMapState, type SpecRoot, type TaskCheck, type TaskReceipt } from "@mermaide/protocol";
import { receiptEvidenceKey, type SourceIdentity, type VerificationEvidence } from "./evidence.ts";
import { quickSpecSections, taskRequirements } from "./context.ts";
import { markdownSections, referencedIds, withoutTaskStatuses } from "./impact.ts";
import { parseRequirements } from "./requirements.ts";
import { documentHash, type SpecDocument } from "./spec-state.ts";
import { allTasks, parseTasks, taskTestMappings } from "./tasks.ts";

export interface SpecMapDocument { readonly file: string; readonly text: string }
export interface SpecMapInput {
  readonly spec: string;
  readonly root: typeof SpecRoot._output;
  readonly documents: Partial<Record<SpecDocument, SpecMapDocument>>;
  readonly receipts: readonly TaskReceipt[];
  readonly evidence?: (receiptKey: string) => VerificationEvidence | undefined;
  readonly currentSource?: SourceIdentity;
  readonly approvedInputs?: Readonly<Record<string, string | null>>;
  readonly query?: SpecMapQuery;
  readonly generatedAt?: string;
  readonly unavailable?: readonly SpecDocument[];
  /** Latest authoritative stored runs that cannot be represented as protocol receipts. */
  readonly latestRunStates?: Readonly<Record<string, { readonly state: Exclude<SpecMapState, "verified">; readonly reason: string }>>;
}

const same = (left: Readonly<Record<string, unknown>>, right: Readonly<Record<string, unknown>>) => JSON.stringify(Object.entries(left).sort()) === JSON.stringify(Object.entries(right).sort());
const checkFacts = (checks: readonly TaskCheck[]) => checks.map(({ name, command, scope, status, exitCode, diagnostic }) => ({ name, command, scope, status, exitCode, diagnostic }));
const checkDiagnostic = (check: TaskCheck) => check.sandboxed && (check.status === "failed" || check.status === "timeout") ? check.diagnostic : undefined;
interface State { readonly state: SpecMapState; readonly reason: string }

/** Independent review records a verdict-derived status and has no process exit code. */
function checkPassed(check: TaskCheck): boolean {
  return check.status === "passed" && (check.name === "review" ? check.exitCode === null : check.exitCode === 0);
}

function verificationState(input: SpecMapInput, run: TaskReceipt | undefined, facts: VerificationEvidence | undefined, checked: Record<string, string>): State {
  if (!run) return { state: "unverified", reason: "No verification receipt; a completed checkbox declares progress only." };
  const checks = run.attemptResults.at(-1)?.checks ?? [];
  const failedChecks = checks.filter((check) => ["failed", "timeout", "error", "denied"].includes(check.status));
  if (failedChecks.some((check) => check.name === "review")) return { state: "failed", reason: "The independent review did not pass." };
  if (run.outcome === "failed" || run.verification === "failed" || failedChecks.length > 0) return { state: "failed", reason: "The latest task run failed or a check could not pass." };
  if (run.verification === "skipped") return { state: "skipped", reason: "Checks in the latest run were explicitly skipped." };
  if (checks.length === 0) return { state: "missing_checks", reason: "The latest receipt contains no checks." };
  const configured = checks.filter((check) => check.command.trim() !== "");
  if (configured.some((check) => check.status === "skipped")) return { state: "skipped", reason: "Checks in the latest run were skipped." };
  if (configured.length === 0) return { state: "missing_checks", reason: "No verification command was configured." };
  if (run.outcome !== "passed" || run.verification !== "passed" || configured.some((check) => !checkPassed(check))) return { state: "unverified", reason: "The latest run did not finish with passing verification." };
  if (!facts || facts.receiptKey !== receiptEvidenceKey(run) || facts.outcome !== run.outcome || !input.approvedInputs || !Object.values(input.approvedInputs).some((hash) => hash !== null)) return { state: "unverified", reason: "Historical or unavailable verification provenance cannot certify this run." };
  if (JSON.stringify(checkFacts(facts.commands)) !== JSON.stringify(checkFacts(checks))) return { state: "unverified", reason: "The evidence does not describe the receipt's executed checks." };
  if (!same(facts.approvedInputs, input.approvedInputs) || !same(facts.checkedInputs, checked) || !facts.source.complete || !input.currentSource?.complete || facts.source.contentSha256 !== input.currentSource.contentSha256 || facts.source.revision !== input.currentSource.revision || (input.unavailable?.length ?? 0) > 0) return { state: "stale", reason: "Approved documents or checked source inputs changed, or their current identity is incomplete." };
  return { state: "verified", reason: "The latest checks passed against current approved documents and complete source identity." };
}

/** Project admitted full Markdown and authoritative receipts; coverage never creates acceptance. */
export function buildSpecMap(input: SpecMapInput): SpecMapSnapshot {
  const query = SpecMapQuery.parse(input.query ?? {});
  const nodes: SpecMapNode[] = [];
  const edges: SpecMapEdge[] = [];
  const checked: Record<string, string> = {};
  const sourceHashes = new WeakMap<SpecMapDocument, string>();
  const source = (document: SpecMapDocument, line: number, endLine = line): SpecMapSource => {
    let sha256 = sourceHashes.get(document);
    if (sha256 === undefined) { sha256 = documentHash(document.text); sourceHashes.set(document, sha256); }
    return { file: document.file, line, endLine, sha256 };
  };
  const add = (id: string, kind: SpecMapNode["kind"], label: string, location: SpecMapSource | null, status: State = { state: "unverified", reason: "Declared coverage; no mapped current passing check." }): SpecMapNode => {
    const node: SpecMapNode = { id, kind, label: label.slice(0, 2000), ...status, source: location, receipt: null, details: null };
    nodes.push(node);
    return node;
  };
  const edge = (from: string, to: string, kind: SpecMapEdge["kind"], label: string, location: SpecMapSource | null) => {
    const id = `${kind}:${from}:${to}:${location?.line ?? "receipt"}`;
    if (!edges.some((existing) => existing.id === id)) edges.push({ id, from, to, kind, label, source: location });
  };
  for (const [name, document] of Object.entries(input.documents)) if (document) checked[name] = documentHash(name === "tasks" ? withoutTaskStatuses(document.text) : document.text);
  // Quick Specs keep their requirements, design, and task checklist in tasks.md.
  const requirements = input.documents.requirements ?? input.documents.tasks;
  if (requirements) for (const block of parseRequirements(requirements.text)) {
    add(`requirement:${block.id}`, "requirement", `R${block.id}: ${block.title}`, source(requirements, block.line));
    for (const criterion of block.criteria) {
      add(`criterion:${criterion.id}`, "criterion", `R${criterion.id}: ${criterion.text}`, source(requirements, criterion.line));
      edge(`requirement:${block.id}`, `criterion:${criterion.id}`, "declared", "Contains criterion", source(requirements, criterion.line));
    }
  }
  const references = (text: string, to: string, document: SpecMapDocument, offset: number) => {
    text.split(/\r?\n/).forEach((line, index) => {
      for (const reference of referencedIds(line)) {
        const from = `${reference.includes(".") ? "criterion" : "requirement"}:${reference}`;
        if (nodes.some((node) => node.id === from)) edge(from, to, "declared", `Declares R${reference}`, source(document, offset + index));
      }
    });
  };
  if (!nodes.some((node) => node.kind === "criterion") && !input.unavailable?.includes("requirements")) add("availability:criteria", "requirement", "No acceptance criteria available", null, { state: "unverified", reason: "This spec has no admitted acceptance criteria. Plan and Bug Fix material does not imply criterion coverage." });
  const combined = input.documents.tasks && quickSpecSections(input.documents.tasks.text).design !== null ? input.documents.tasks : undefined;
  const design = input.documents.design ?? combined;
  if (design) {
    const ordinals = new Map<string, number>();
    for (const section of markdownSections(design.text).filter((section) => input.documents.design || section.path.split(" › ").some((heading) => /^design$/i.test(heading)))) {
      const ordinal = (ordinals.get(section.path) ?? 0) + 1;
      ordinals.set(section.path, ordinal);
      const id = `design:${documentHash(section.path).slice(0, 24)}:${ordinal}`;
      add(id, "design", section.path, source(design, section.line));
      references(`${design.text.split(/\r?\n/)[section.line] ?? ""}\n${section.text}`, id, design, section.line);
    }
  }
  const latest = new Map<string, TaskReceipt>();
  for (const run of [...input.receipts].filter((run) => run.spec === input.spec && run.root === input.root).sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.at.localeCompare(a.at) || receiptEvidenceKey(a).localeCompare(receiptEvidenceKey(b)))) if (!latest.has(run.task)) latest.set(run.task, run);
  const taskDocument = input.documents.tasks;
  const mapped = new Map<string, State[]>();
  const taskMappings = new Map<string, { hasChecks: boolean; ranMappedTest: boolean }>();
  const tasks = taskDocument ? parseTasks(taskDocument.text) : undefined;
  if (tasks && taskDocument) for (const task of allTasks(tasks)) {
    if (!task.id) continue;
    const id = `task:${task.id}`;
    const run = latest.get(task.id);
    let facts: VerificationEvidence | undefined;
    try { facts = run ? input.evidence?.(receiptEvidenceKey(run)) : undefined; } catch { /* A corrupt or unreadable archive is unverified. */ }
    if (facts && (!run || facts.receiptKey !== receiptEvidenceKey(run) || facts.id !== facts.receiptKey)) facts = undefined;
    const unavailable = new Set<string>(input.unavailable ?? []);
    const admittedInputs = <T>(inputs: Readonly<Record<string, T>>) => Object.fromEntries(Object.entries(inputs).filter(([document]) => !unavailable.has(document)));
    const provenance = facts ? { evidenceId: facts.id, approvedInputs: admittedInputs(facts.approvedInputs), checkedInputs: admittedInputs(facts.checkedInputs), sourceRevision: facts.source.revision, sourceSha256: facts.source.contentSha256, platform: `${facts.platform.os} ${facts.platform.arch} · Node ${facts.platform.node}`.slice(0, 200), at: facts.at, outcome: facts.outcome } : null;
    const status = input.latestRunStates?.[task.id] ?? verificationState(input, run, facts, checked);
    const checks = run?.attemptResults.at(-1)?.checks ?? [];
    const taskDiagnostic = checks.map(checkDiagnostic).find(diagnostic => diagnostic !== undefined);
    const node = add(id, "task", `${task.id} ${task.title}`, source(taskDocument, task.line), status);
    if (run) node.receipt = { task: run.task, startedAt: run.startedAt, sessionId: run.sessionId };
    node.details = taskDiagnostic ? { ...provenance, diagnostic: taskDiagnostic } : provenance;
    for (const line of task.details) {
      const text = tasks.lines[line]?.text ?? "";
      if (/_Requirements\s*:/i.test(text)) references(text, id, taskDocument, line);
    }
    const mappings = taskTestMappings(tasks, task);
    if (mappings.size > 0) {
      const criteria = taskRequirements(tasks, task);
      for (const [criterion, commands] of mappings) {
        if (!criteria.includes(criterion)) continue;
        const criterionId = `criterion:${criterion}`;
        const prior = taskMappings.get(criterionId);
        taskMappings.set(criterionId, {
          hasChecks: Boolean(prior?.hasChecks) || checks.length > 0,
          ranMappedTest: Boolean(prior?.ranMappedTest) || checks.some(check => check.name === "test" && check.exitCode !== null && commands.has(check.command)),
        });
      }
    }
    if (!run) continue;
    for (const [index, check] of checks.entries()) {
      if (!check.command.trim() && check.status === "skipped") continue;
      const evidenceId = `evidence:${receiptEvidenceKey(run)}:${index}`;
      const evidenceNode = add(evidenceId, "evidence", `${task.id}: ${check.name} (${check.status})`, null, status);
      evidenceNode.receipt = { task: run.task, startedAt: run.startedAt, sessionId: run.sessionId };
      const diagnostic = checkDiagnostic(check);
      evidenceNode.details = { ...(provenance ?? {}), command: check.command.slice(0, 4000), at: facts?.at ?? run.at, outcome: check.status, ...(diagnostic ? { diagnostic } : {}) };
      edge(id, evidenceId, "evidence", `${check.name}: ${check.status}`, null);
      for (const claim of facts?.claims ?? []) {
        const criterionId = `criterion:${claim.criterion.replace(/^R/, "")}`;
        if (claim.check !== check.name || !nodes.some((candidate) => candidate.id === criterionId)) continue;
        edge(criterionId, evidenceId, "evidence", `Explicit ${check.name} claim`, null);
        const claimStatus = checkPassed(check) ? status : { state: check.status === "skipped" ? "skipped" as const : "failed" as const, reason: `The mapped ${check.name} check ${check.status}.` };
        mapped.set(criterionId, [...(mapped.get(criterionId) ?? []), claimStatus]);
      }
    }
  }
  for (const document of input.unavailable ?? []) add(`unavailable:${document}`, document === "tasks" ? "task" : document === "design" ? "design" : "requirement", `${document}.md unavailable`, null, { state: "unverified", reason: "This document is unavailable under the current read policy." });
  const precedence: SpecMapState[] = ["failed", "stale", "skipped", "missing_checks", "unverified", "verified"];
  for (const node of nodes.filter((node) => node.kind === "criterion")) {
    const claims = mapped.get(node.id);
    if (claims?.length) {
      const status = [...claims].sort((a, b) => precedence.indexOf(a.state) - precedence.indexOf(b.state))[0]!;
      node.state = status.state;
      node.reason = status.reason;
      continue;
    }
    const mapping = taskMappings.get(node.id);
    if (mapping?.ranMappedTest) node.reason = "The mapped test ran. Current criterion evidence is unavailable.";
    else if (mapping?.hasChecks) node.reason = "The mapped test command did not run in the latest task attempt.";
    else if (mapping) node.reason = "A task maps a test to this criterion. No check attempt is recorded.";
    else if (input.unavailable?.includes("tasks")) node.reason = "The task document is unavailable, so test mappings could not be checked.";
    else if (edges.some((candidate) => candidate.from === node.id && candidate.label !== "Contains criterion")) node.reason = "No task maps a test to this criterion.";
    else node.reason = "No declared design or task coverage and no test mapping.";
  }
  let candidates = nodes;
  const neighborhood = (seed: string) => {
    const selected = new Set([seed]);
    for (const link of edges) if (link.from === seed || link.to === seed) { selected.add(link.from); selected.add(link.to); }
    for (const link of edges) if (link.kind === "evidence" && selected.has(link.from)) selected.add(link.to);
    return selected;
  };
  for (const seed of [query.criterion ? `${query.criterion.replace(/^R/, "").includes(".") ? "criterion" : "requirement"}:${query.criterion.replace(/^R/, "")}` : undefined, query.task ? `task:${query.task}` : undefined]) if (seed) { const selected = neighborhood(seed); candidates = candidates.filter((node) => selected.has(node.id)); }
  const defaultAnchor = !query.criterion && !query.task && !query.state ? (nodes.find((node) => node.kind === "criterion") ?? nodes.find((node) => node.kind === "task"))?.id : undefined;
  if (defaultAnchor) {
    const selected = neighborhood(defaultAnchor);
    candidates = candidates.filter((node) => selected.has(node.id) || node.id.startsWith("availability:") || node.id.startsWith("unavailable:"));
  }
  if (query.state) candidates = candidates.filter((node) => node.state === query.state);
  const rank = { requirement: 0, criterion: 1, design: 2, task: 3, evidence: 4 };
  const anchors = new Set([defaultAnchor ?? "", query.criterion ? `${query.criterion.replace(/^R/, "").includes(".") ? "criterion" : "requirement"}:${query.criterion.replace(/^R/, "")}` : "", query.task ? `task:${query.task}` : ""]);
  candidates = [...candidates].sort((a, b) => Number(anchors.has(b.id)) - Number(anchors.has(a.id)) || rank[a.kind] - rank[b.kind] || (a.source?.line ?? 0) - (b.source?.line ?? 0) || a.id.localeCompare(b.id));
  const selectedNodes = candidates.slice(0, query.limit ?? 60);
  const selectedIds = new Set(selectedNodes.map((node) => node.id));
  const selectedEdges = edges.filter((link) => selectedIds.has(link.from) && selectedIds.has(link.to)).sort((a, b) => a.id.localeCompare(b.id)).slice(0, 2000);
  const omitted = { nodes: nodes.length - selectedNodes.length, edges: edges.length - selectedEdges.length };
  const snapshotId = documentHash(JSON.stringify({ spec: input.spec, root: input.root, query, nodes, edges, omitted, currentSource: input.currentSource, approvedInputs: input.approvedInputs, checked }));
  return { spec: input.spec, root: input.root, snapshotId, nodes: selectedNodes, edges: selectedEdges, omitted, generatedAt: input.generatedAt ?? new Date().toISOString() };
}
