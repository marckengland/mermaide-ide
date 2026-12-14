import { useCallback, useEffect, useRef, useState } from "react";
import { BoardSnapshot, type BoardCard, type BoardNativeAction } from "@mermaide/protocol";
import type { HostChannel } from "../shared/host.ts";
import { t } from "../shared/l10n.ts";

const columns = [["queued", "Queued"], ["working", "Working"], ["waiting", "Waiting on you"], ["review", "In review"], ["done", "Done"]] as const;
const keyOf = (spec: { root: string; spec: string }) => `${spec.root}/${spec.spec}`;
const duration = (ms: number) => `${Math.floor(ms / 60_000)}m ${Math.floor(ms / 1000) % 60}s`;
function activityLabel(card: BoardCard): string {
  if (card.activity.stalled) return t("No recent progress. Open the worker to inspect; this is not a failure or success result.");
  if (card.activity.kind === "tool") return t("Running {0}", card.activity.operation ?? "tool");
  return ({ idle: t("No active operation"), working: t("Working"), permission: t("Waiting for permission"), question: t("Waiting for your answer"), budget: t("Waiting for budget approval"), verification: t("Verifying task"), disconnected: t("Worker disconnected") } as Record<string, string>)[card.activity.kind]!;
}

export function BoardApp({ host }: { host: HostChannel }) {
  const [snapshot, setSnapshot] = useState<BoardSnapshot | null>(null), [error, setError] = useState<string | null>(null);
  const [crewBusy,setCrewBusy]=useState(false);
  const [loading, setLoading] = useState(true), [connected, setConnected] = useState(true), [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState(""), [checked, setChecked] = useState<{ source: string; tasks: string[] }>({ source: "", tasks: [] }), [acknowledged, setAcknowledged] = useState("");
  const [now, setNow] = useState(Date.now()), [loadedAt, setLoadedAt] = useState(Date.now());
  const generation = useRef(0), alive = useRef(true), connectedRef = useRef(true), latest = useRef<BoardSnapshot | null>(null);
  const selectionRef = useRef("");
  const load = useCallback(async () => {
    if (!connectedRef.current) return;
    const mine = ++generation.current; setLoading(true);
    const result = await host.call("getBoard", {}, BoardSnapshot);
    if (!alive.current || mine !== generation.current) return;
    setLoading(false);
    if (!result.ok) { setError(result.error.message); setSnapshot(null); latest.current = null; return; }
    if (latest.current?.epoch === result.value.epoch && latest.current.revision > result.value.revision) return;
    const nextSelection = result.value.candidates.some(spec => keyOf(spec) === selectionRef.current) ? selectionRef.current : result.value.candidates[0] ? keyOf(result.value.candidates[0]) : "";
    if (nextSelection !== selectionRef.current) { selectionRef.current = nextSelection; setSelection(nextSelection); setChecked({ source: nextSelection, tasks: [] }); setAcknowledged(""); }
    latest.current = result.value; setSnapshot(result.value); setLoadedAt(Date.now()); setError(null);
  }, [host]);
  useEffect(() => {
    alive.current = true; void load(); let scheduled: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => { if (scheduled) return; scheduled = setTimeout(() => { scheduled = undefined; void load(); }, 60); };
    const reset = () => { generation.current++; latest.current = null; setSnapshot(null); setChecked({ source: "", tasks: [] }); setAcknowledged(""); refresh(); };
    const stops = [host.subscribe(["mermaide.board", "mermaide.board.stalled", "mermaide.task", "config.changed"], refresh), host.onReset(reset), ...(host.onContributionsChanged?[host.onContributionsChanged(refresh)]:[]), host.onStatus(state => {
      const healthy = state.kind === "healthy"; connectedRef.current = healthy; setConnected(healthy);
      if (healthy) refresh(); else { generation.current++; latest.current = null; setSnapshot(null); setChecked({ source: "", tasks: [] }); setAcknowledged(""); }
    })];
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => { alive.current = false; generation.current++; clearTimeout(scheduled); clearInterval(timer); for (const stop of stops) stop(); };
  }, [host, load]);
  const candidates = snapshot?.candidates ?? [], selected = candidates.find(spec => keyOf(spec) === selection);
  const tasks = checked.source === selection ? checked.tasks.filter(id => selected?.tasks.some(task => task.id === id)) : [], independent = acknowledged !== "" && acknowledged === selection;
  const action = async (card: BoardCard, kind: BoardNativeAction["action"] | "stop") => {
    if (busy || !connected || !snapshot || loading) return;
    const mine = generation.current; setBusy(true); setError(null);
    try {
      const result = kind === "stop" && card.executionKey
        ? await host.call("stopBoardTask", { params: { id: card.id }, body: { operationKey: card.executionKey } }, BoardSnapshot)
        : host.boardAction ? await host.boardAction({ id: card.id, action: kind as BoardNativeAction["action"] }) : { ok: false as const, error: { message: t("Native task actions are unavailable.") } };
      if (!alive.current || mine !== generation.current) return;
      if (!result.ok) setError(result.error.message); else await load();
    } finally { if (alive.current) setBusy(false); }
  };
  const crewAction=async(action:"setup"|"dispatch"|"dashboard")=>{if(crewBusy||loading||!connected)return;setCrewBusy(true);try{const result=await host.crewAction?.({action});if(result&&!result.ok)setError(result.error.message);else await load();}finally{if(alive.current)setCrewBusy(false);}};
  const enqueue = async () => {
    if (!selected || !independent || !tasks.length || busy || loading || !connected) return;
    setBusy(true); const source = selection, epoch = snapshot?.epoch;
    try {
      const result = await host.call("queueBoardTasks", { body: { spec: selected.spec, root: selected.root, tasks, independent: true } }, BoardSnapshot);
      if (!alive.current || selectionRef.current !== source || latest.current?.epoch !== epoch) return;
      if (!result.ok) setError(result.error.message); else { setChecked({ source, tasks: [] }); setAcknowledged(""); await load(); }
    } finally { if (alive.current) setBusy(false); }
  };
  return <main className="panel board-panel">
    <header className="board-header"><div><h1>{t("Task Board")}</h1><p>{t("Independent work, explicit progress, reviewed results.")}</p></div><button disabled={busy || loading || !connected} onClick={() => void load()}>{t("Refresh")}</button></header>
    {snapshot?.crew?<section aria-label={t("Kiro Crew connection")}><h2>{t("Kiro Crew")}</h2><p>{snapshot.crew.mode==="api"?t("Connected to reviewed Crew Gateway. Crew owns execution, permissions and billing."):snapshot.crew.enabled?t("Crew API unavailable or incompatible. Dashboard links remain available."):t("Crew connection is off.")}</p>
      <button disabled={crewBusy||loading||!connected} onClick={()=>void crewAction("setup")}>{t("Configure Crew")}</button>
      {snapshot.crew.enabled?<button disabled={crewBusy||loading||!connected} onClick={()=>void crewAction("dashboard")}>{t("Open Crew dashboard")}</button>:null}
      {snapshot.crew.mode==="api"?<button disabled={crewBusy||loading||!connected} onClick={()=>void crewAction("dispatch")}>{t("Dispatch to Crew")}</button>:null}
    </section>:null}
    {!connected ? <p role="status">{t("Core disconnected. Actions are unavailable.")}</p> : null}
    {loading && connected ? <p role="status">{t("Loading task board…")}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
    {snapshot?.problem ? <p role="status">{snapshot.problem}</p> : null}
    {selected ? <details className="board-queue" open><summary>{t("Queue independent tasks")}</summary>
      <p>{t("Uses committed HEAD. Open each worktree and review its configuration and project commands before execution starts.")}</p>
      <label>{t("Spec")}<select aria-label={t("Spec")} value={keyOf(selected)} disabled={busy} onChange={event => { const source = event.currentTarget.value; selectionRef.current = source; setSelection(source); setChecked({ source, tasks: [] }); setAcknowledged(""); }}>{candidates.map(spec => <option key={keyOf(spec)} value={keyOf(spec)}>{keyOf(spec)}</option>)}</select></label>
      <fieldset disabled={busy}><legend>{t("Tasks")}</legend>{selected.tasks.map(task => <label key={task.id}><input type="checkbox" checked={tasks.includes(task.id)} onChange={event => { const enabled = event.currentTarget.checked; setChecked(current => ({ source: selection, tasks: enabled ? [...(current.source === selection ? current.tasks : []), task.id] : current.tasks.filter(id => id !== task.id) })); }} />{`${task.id} ${task.title}`}</label>)}</fieldset>
      <label><input type="checkbox" checked={independent} disabled={busy} onChange={event => setAcknowledged(event.currentTarget.checked ? selection : "")} />{t("These tasks are independent and their prerequisites are merged")}</label>
      <button disabled={busy || loading || !connected || !tasks.length || !independent || !!snapshot?.problem} onClick={() => void enqueue()}>{t("Queue selected tasks")}</button>
    </details> : snapshot ? <p>{t("No approved unfinished tasks are available to queue.")}</p> : null}
    {snapshot?.extensionProblems?.length ? <aside role="status" aria-label={t("Extension sources")}><ul>{snapshot.extensionProblems.map(problem=><li key={problem}>{problem}</li>)}</ul></aside> : null}
    <div className="board-columns" aria-label={t("Task columns")}>{columns.map(([id, title]) => {
      const cards = snapshot?.cards.filter(card => card.column === id) ?? [];
      return <section className="board-column" key={id} aria-labelledby={`column-${id}`}><h2 id={`column-${id}`} aria-label={t(title)}>{t(title)} <span aria-label={t("{0} tasks", cards.length)}>{cards.length}</span></h2>
        {cards.length ? <ul>{cards.map(card => <li key={card.id}><article className={`board-card${card.activity.stalled ? " stalled" : ""}`} aria-label={`${card.spec} / ${card.task}`}>
          <p className="board-source">{card.source.name}</p><h3>{card.spec} / {card.task}</h3>
          <dl><div><dt>{t("Worktree")}</dt><dd>{card.source.kind==="crew"?t("Managed by Crew"):card.branch ?? t("Not prepared")}</dd></div><div><dt>{t("Model")}</dt><dd>{card.source.kind==="crew"?t("Not reported by Crew"):card.model ?? t("Not selected")}</dd></div>
          <div><dt>{t("Cost")}</dt><dd>{card.cost.usd === null ? t("Unknown; usage unavailable") : card.cost.complete ? `$${card.cost.usd.toFixed(4)}` : t("At least ${0} · incomplete", card.cost.usd.toFixed(4))}</dd></div>
          <div><dt>{t("Elapsed")}</dt><dd>{card.source.kind==="crew"?t("Not reported by Crew"):duration(card.elapsedMs + (["working", "waiting", "queued"].includes(card.column) ? Math.max(0, now - loadedAt) : 0))}</dd></div></dl>
          <p className="board-activity">{activityLabel(card)}</p>{card.reason ? <p>{card.reason}</p> : null}
          <div className="board-actions">{(["open", "stop", "review", "merge"] as const).filter(kind => ({ open: card.canOpen, stop: card.canStop, review: card.canReview, merge: card.canMerge })[kind]).map(kind => <button key={kind} disabled={busy || loading || !connected} aria-label={t("{0} {1} / {2}", { open: t("Open"), stop: t("Stop"), review: t("Review"), merge: t("Merge") }[kind], card.spec, card.task)} onClick={() => void action(card, kind)}>{({ open: t("Open"), stop: t("Stop"), review: t("Review diff"), merge: t("Merge…") })[kind]}</button>)}</div>
        </article></li>)}</ul> : <p className="board-empty">{t("No tasks")}</p>}
      </section>;
    })}</div>
  </main>;
}
