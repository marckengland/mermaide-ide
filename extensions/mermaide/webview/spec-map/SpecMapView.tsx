import { useState, type KeyboardEvent } from "react";
import type { SpecMapEdge, SpecMapNode, SpecMapQuery, SpecMapSnapshot, SpecMapState } from "@mermaide/protocol";
import { Button } from "../shared/controls.tsx";
import { t } from "../shared/l10n.ts";
import { COLUMN_GAP, GRAPH_PADDING, mapLayout, NODE_HEIGHT, NODE_WIDTH } from "./model.ts";

export interface SpecMapViewProps {
  readonly snapshot: SpecMapSnapshot | null;
  readonly query: SpecMapQuery;
  readonly onQuery: (query: SpecMapQuery) => void;
  readonly onOpen: (targetId: string) => void;
  readonly onRefresh: () => void;
  readonly loading: boolean;
  readonly error: string | null;
}

const states: readonly SpecMapState[] = ["unverified", "missing_checks", "skipped", "failed", "stale", "verified"];

function stateLabel(state: SpecMapState): string {
  switch (state) {
    case "unverified": return t("Unverified");
    case "missing_checks": return t("Missing checks");
    case "skipped": return t("Skipped");
    case "failed": return t("Failed");
    case "stale": return t("Stale");
    case "verified": return t("Verified");
  }
}

function kindLabel(kind: SpecMapNode["kind"]): string {
  switch (kind) {
    case "requirement": return t("Requirement");
    case "criterion": return t("Criterion");
    case "design": return t("Design");
    case "task": return t("Task");
    case "evidence": return t("Evidence");
  }
}

function edgeLabel(edge: SpecMapEdge): string {
  return edge.kind === "declared" ? t("Declared coverage") : t("Executed evidence");
}

function clipped(text: string, length: number): string {
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

function activateKey(event: KeyboardEvent<SVGGElement>, activate: () => void): void {
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  activate();
}

function Filters({ query, onQuery, onRefresh, loading }: Pick<SpecMapViewProps, "query" | "onQuery" | "onRefresh" | "loading">) {
  const [criterion, setCriterion] = useState(query.criterion ?? "");
  const [task, setTask] = useState(query.task ?? "");
  const [state, setState] = useState(query.state ?? "");
  return (
    <form className="toolbar spec-map-filters" aria-label={t("Spec Map filters")} onSubmit={(event) => {
      event.preventDefault();
      const next: SpecMapQuery = { ...query };
      delete next.criterion; delete next.task; delete next.state;
      if (criterion.trim()) next.criterion = criterion.trim();
      if (task.trim()) next.task = task.trim();
      if (states.includes(state as SpecMapState)) next.state = state as SpecMapState;
      onQuery(next);
    }}>
      <label>{t("Criterion")}<input value={criterion} onChange={(event) => setCriterion(event.currentTarget.value)} spellCheck={false} /></label>
      <label>{t("Task")}<input value={task} onChange={(event) => setTask(event.currentTarget.value)} spellCheck={false} /></label>
      <label>{t("State")}<select aria-label={t("State")} value={state} onChange={(event) => setState(event.currentTarget.value)}><option value="">{t("All states")}</option>{states.map((value) => <option key={value} value={value}>{stateLabel(value)}</option>)}</select></label>
      <Button type="submit" disabled={loading}>{t("Apply filters")}</Button>
      <Button secondary onClick={onRefresh} disabled={loading}>{t("Refresh")}</Button>
    </form>
  );
}

export function SpecMapView({ snapshot, query, onQuery, onOpen, onRefresh, loading, error }: SpecMapViewProps) {
  const [mode, setMode] = useState<"graph" | "list">("graph");
  const [selected, setSelected] = useState<string | null>(null);
  const open = (id: string) => { setSelected(id); onOpen(id); };
  const node = snapshot?.nodes.find((item) => item.id === selected);
  const edge = snapshot?.edges.find((item) => item.id === selected);
  return (
    <section className="spec-map" aria-label={t("Spec Map")} aria-busy={loading}>
      <p className="hint">{t("Declared coverage records intended links. Only current passing evidence can verify acceptance.")}</p>
      <Filters key={`${query.root ?? ""}:${query.criterion ?? ""}:${query.task ?? ""}:${query.state ?? ""}`} query={query} onQuery={onQuery} onRefresh={onRefresh} loading={loading} />
      {error ? <div className="error" role="alert">{error}</div> : null}
      {loading ? <p role="status">{t("Loading Spec Map…")}</p> : null}
      {snapshot ? <>
        <div className="toolbar" role="group" aria-label={t("Spec Map presentation")}>
          <Button secondary aria-pressed={mode === "graph"} onClick={() => setMode("graph")}>{t("Graph view")}</Button>
          <Button secondary aria-pressed={mode === "list"} onClick={() => setMode("list")}>{t("List view")}</Button>
        </div>
        <p className="hint spec-map-legend">{t("Declared coverage")} <span className="spec-map-line declared" aria-hidden="true" /> {t("Executed evidence")} <span className="spec-map-line evidence" aria-hidden="true" /></p>
        {snapshot.omitted.nodes || snapshot.omitted.edges ? <p className="notice" role="status">{t("{0} nodes and {1} edges omitted. Narrow the filters to inspect a smaller neighborhood.", snapshot.omitted.nodes, snapshot.omitted.edges)}</p> : null}
        {snapshot.nodes.length ? mode === "graph" ? <Graph snapshot={snapshot} selected={selected} onOpen={open} /> : <MapList snapshot={snapshot} selected={selected} onOpen={open} /> : <p role="status">{t("No nodes match these filters.")}</p>}
        <section className="spec-map-selection" aria-label={t("Selected item")}>
          {node ? <><h2>{node.label}</h2><p>{kindLabel(node.kind)} · {stateLabel(node.state)}</p><p>{node.reason}</p>{node.source ? <p>{t("Source: {0}, line {1}", node.source.file, node.source.line + 1)}</p> : null}{node.receipt ? <p>{t("Receipt for task {0}, started {1}", node.receipt.task, node.receipt.startedAt)}</p> : null}{node.details ? <dl>{node.details.command ? <><dt>{t("Command")}</dt><dd><code>{node.details.command}</code></dd></> : null}{node.details.platform ? <><dt>{t("Platform")}</dt><dd>{node.details.platform}</dd></> : null}{node.details.at ? <><dt>{t("Checked at")}</dt><dd>{node.details.at}</dd></> : null}{node.details.outcome ? <><dt>{t("Outcome")}</dt><dd>{node.details.outcome}</dd></> : null}</dl> : null}{node.details ? <EvidenceIdentity details={node.details} /> : null}</> : edge ? <><h2>{edge.label}</h2><p>{edgeLabel(edge)}</p><p>{t("{0} → {1}", snapshot.nodes.find((item) => item.id === edge.from)?.label ?? edge.from, snapshot.nodes.find((item) => item.id === edge.to)?.label ?? edge.to)}</p>{edge.source ? <p>{t("Source: {0}, line {1}", edge.source.file, edge.source.line + 1)}</p> : null}</> : <p className="hint">{t("Select a node or connection to open its source or receipt.")}</p>}
          {node?.kind === "criterion" ? <CriterionEvidence snapshot={snapshot} criterionId={node.id} onOpen={onOpen} /> : null}
        </section>
      </> : !loading && !error ? <p role="status">{t("Select a spec to view its map.")}</p> : null}
    </section>
  );
}

function CriterionEvidence({ snapshot, criterionId, onOpen }: { readonly snapshot: SpecMapSnapshot; readonly criterionId: string; readonly onOpen: SpecMapViewProps["onOpen"] }) {
  const nodes = new Map(snapshot.nodes.map(node => [node.id, node]));
  const checks = snapshot.edges.flatMap(edge => {
    if (edge.kind !== "evidence" || edge.from !== criterionId) return [];
    const check = nodes.get(edge.to);
    return check?.kind === "evidence" && check.receipt && check.details?.command
      ? [{ targetId: edge.id, label: check.label, state: check.state, command: check.details.command }]
      : [];
  });
  if (checks.length === 0) return null;
  return <ul className="spec-map-checks" aria-label={t("Mapped checks")}>
    {checks.map(({ targetId, label, state, command }) => <li key={targetId}>
      <code>{command}</code>
      <span>{stateLabel(state)}</span>
      <Button secondary aria-label={t("Open receipt for {0}", label)} onClick={() => onOpen(targetId)}>{t("Open receipt")}</Button>
    </li>)}
  </ul>;
}

interface PresentationProps { readonly snapshot: SpecMapSnapshot; readonly selected: string | null; readonly onOpen: (id: string) => void }

function Graph({ snapshot, selected, onOpen }: PresentationProps) {
  const layout = mapLayout(snapshot);
  const positions = new Map(layout.nodes.map((item) => [item.node.id, item]));
  return <div className="spec-map-canvas" role="region" aria-label={t("Spec Map graph")} tabIndex={0}>
    <svg width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`} role="group" aria-label={t("Spec Map graph nodes and connections")}>
      {[t("Requirements"), t("Design"), t("Tasks"), t("Evidence")].map((label, index) => <text className="spec-map-column" key={label} x={GRAPH_PADDING + index * (NODE_WIDTH + COLUMN_GAP)} y={24}>{label}</text>)}
      {snapshot.edges.map((edge) => {
        const from = positions.get(edge.from); const to = positions.get(edge.to);
        if (!from || !to) return null;
        const forwards = to.x >= from.x;
        const x1 = from.x + (forwards ? NODE_WIDTH : 0); const x2 = to.x + (forwards ? 0 : NODE_WIDTH);
        const y1 = from.y + NODE_HEIGHT / 2; const y2 = to.y + NODE_HEIGHT / 2;
        const middle = (x1 + x2) / 2;
        const d = `M ${x1} ${y1} C ${middle} ${y1}, ${middle} ${y2}, ${x2} ${y2}`;
        return <g key={edge.id} className={`spec-map-edge ${edge.kind}`} role="button" tabIndex={0} aria-label={t("Open {0}: {1}", edgeLabel(edge), edge.label)} aria-pressed={selected === edge.id} onClick={() => onOpen(edge.id)} onKeyDown={(event) => activateKey(event, () => onOpen(edge.id))}><title>{edgeLabel(edge)}: {edge.label}</title><path className="spec-map-edge-hit" d={d} /><path className="spec-map-edge-line" d={d} /></g>;
      })}
      {layout.nodes.map(({ node, x, y }) => <g key={node.id} transform={`translate(${x}, ${y})`} className={`spec-map-node ${node.state}`} role="button" tabIndex={0} aria-label={t("Open {0}", node.label)} aria-pressed={selected === node.id} onClick={() => onOpen(node.id)} onKeyDown={(event) => activateKey(event, () => onOpen(node.id))}>
        <title>{node.label}: {stateLabel(node.state)}. {node.reason}</title><rect width={NODE_WIDTH} height={NODE_HEIGHT} rx={3} /><text x={12} y={22} className="spec-map-node-label">{clipped(node.label, 31)}</text><text x={12} y={44}>{kindLabel(node.kind)} · {stateLabel(node.state)}</text><text x={12} y={67} className="spec-map-node-reason">{clipped(node.reason, 34)}</text>
      </g>)}
    </svg>
  </div>;
}

function MapList({ snapshot, selected, onOpen }: PresentationProps) {
  const labels = new Map(snapshot.nodes.map((node) => [node.id, node.label]));
  return <div className="spec-map-lists">
    <h2>{t("Nodes")}</h2><ul aria-label={t("Spec Map nodes")}>{snapshot.nodes.map((node) => <li key={node.id}><button type="button" className="link" aria-label={t("Open {0}", node.label)} aria-pressed={selected === node.id} onClick={() => onOpen(node.id)}>{node.label}</button><p>{kindLabel(node.kind)} · {stateLabel(node.state)} · {node.reason}</p>{node.receipt ? <p>{t("Receipt for task {0}, started {1}", node.receipt.task, node.receipt.startedAt)}</p> : null}</li>)}</ul>
    <h2>{t("Connections")}</h2><ul aria-label={t("Spec Map connections")}>{snapshot.edges.map((edge) => <li key={edge.id}><button type="button" className="link" aria-label={t("Open {0}: {1}", edgeLabel(edge), edge.label)} aria-pressed={selected === edge.id} onClick={() => onOpen(edge.id)}>{edgeLabel(edge)}: {edge.label}</button><p>{t("{0} → {1}", labels.get(edge.from) ?? edge.from, labels.get(edge.to) ?? edge.to)}</p></li>)}</ul>
  </div>;
}

function EvidenceIdentity({ details }: { readonly details: NonNullable<SpecMapNode["details"]> }) {
  return <dl>
    {details.evidenceId ? <><dt>{t("Evidence archive ID")}</dt><dd><code>{details.evidenceId}</code></dd></> : null}
    {details.approvedInputs ? <><dt>{t("Approved inputs")}</dt><dd><ul>{Object.entries(details.approvedInputs).map(([name, hash]) => <li key={name}>{name}: <code>{hash ?? t("Not approved")}</code></li>)}</ul></dd></> : null}
    {details.checkedInputs ? <><dt>{t("Checked inputs")}</dt><dd><ul>{Object.entries(details.checkedInputs).map(([name, hash]) => <li key={name}>{name}: <code>{hash}</code></li>)}</ul></dd></> : null}
    {details.sourceRevision !== undefined ? <><dt>{t("Checked source revision")}</dt><dd><code>{details.sourceRevision ?? t("No source revision")}</code></dd></> : null}
    {details.sourceSha256 ? <><dt>{t("Checked source SHA-256")}</dt><dd><code>{details.sourceSha256}</code></dd></> : null}
  </dl>;
}
