import { useEffect, useRef, useState, type ReactNode } from "react";
import { SpecList, SpecMapSnapshot, SessionChanges, type SessionId, type SpecSummary } from "@mermaide/protocol";
import type { HostChannel } from "../shared/host.ts";
import { t } from "../shared/l10n.ts";
import { Artifacts } from "./Artifacts.tsx";

export function FocusFrame({ host, surface, healthy, sessionId, sessions, attention, onSelect, children }: {
  readonly host: HostChannel; readonly surface: "sidebar" | "editor"; readonly healthy: boolean; readonly sessionId: SessionId | null;
  readonly sessions: readonly { id: SessionId; title: string; status: string }[]; readonly attention: readonly { sessionId: SessionId }[];
  readonly onSelect: (id: SessionId) => void; readonly children: ReactNode;
}) {
  const [active, setActive] = useState(false), [collapsed, setCollapsed] = useState(false), [contextOpen, setContextOpen] = useState(true);
  const [opened, setOpened] = useState(false);
  useEffect(() => { if (active) setOpened(true); }, [active]);
  const history = useRef<SessionId[]>([]), position = useRef(-1), navigating = useRef(false);
  const [, redraw] = useState(0);
  useEffect(() => host.onFocusLayout?.(setActive), [host]);
  useEffect(() => {
    if (!sessionId) return;
    if (navigating.current) navigating.current = false;
    else if (history.current[position.current] !== sessionId) { history.current = [...history.current.slice(0, position.current + 1), sessionId]; position.current = history.current.length - 1; }
    redraw(n => n + 1);
  }, [sessionId]);
  const move = (direction: number) => {
    let next = position.current + direction;
    while (next >= 0 && next < history.current.length) {
      const id = history.current[next]!;
      if (sessions.some(item => item.id === id)) { position.current = next; navigating.current = true; onSelect(id); redraw(n => n + 1); return; }
      next += direction;
    }
  };
  const focus = surface === "editor" && active;
  return <div className={`focus-frame${focus ? " focus-active" : ""}${collapsed ? " rail-collapsed" : ""}${!contextOpen ? " context-collapsed" : ""}`}>
    {focus ? <div className="focus-toolbar" role="region" aria-label={t("Focus layout controls")}><h1>{t("Agent Focus")}</h1>
      <button type="button" onClick={() => setCollapsed(value => !value)} aria-expanded={!collapsed}>{collapsed ? t("Expand session rail") : t("Collapse session rail")}</button>
      <button type="button" disabled={position.current <= 0} onClick={() => move(-1)}>{t("Back")}</button>
      <button type="button" disabled={position.current >= history.current.length - 1} onClick={() => move(1)}>{t("Forward")}</button>
      <button type="button" aria-expanded={contextOpen} onClick={() => setContextOpen(value => !value)}>{t("Context")}</button>
      <button type="button" onClick={() => host.command("mermaide.focus.toggle")}>{t("Classic editor")}</button></div> : null}
    {focus && !collapsed ? <nav className="focus-sessions" aria-label={t("Focus sessions")}><h2>{t("Sessions")}</h2><ul>{sessions.map(session => <li key={session.id}><button type="button" aria-current={session.id === sessionId ? "page" : undefined} onClick={() => onSelect(session.id)}>{session.title}{attention.some(card => card.sessionId === session.id) ? <span> · {t("Needs attention")}</span> : session.status === "running" ? <span> · {t("Running")}</span> : null}</button></li>)}</ul></nav> : null}
    <div className="focus-chat">{children}</div>
    <aside className="focus-context" hidden={!focus || !contextOpen} aria-label={t("Session context")}>
      <h2>{t("Session context")}</h2>
      {(focus || opened) && sessionId ? <FocusContext key={sessionId} host={host} sessionId={sessionId} healthy={healthy} /> : null}
    </aside>
    {sessionId ? <div role="region" aria-label={t("Session artifacts")} hidden={focus && !contextOpen} className={focus ? "focus-artifacts" : "chat-artifacts"}><Artifacts key={sessionId} host={host} sessionId={sessionId} healthy={healthy} /></div> : null}
  </div>;
}

function FocusContext({ host, sessionId, healthy }: { readonly host: HostChannel; readonly sessionId: SessionId; readonly healthy: boolean }) {
  const [specs, setSpecs] = useState<SpecSummary[]>([]), [selected, setSelected] = useState("");
  const [map, setMap] = useState<SpecMapSnapshot>(), [files, setFiles] = useState<string[]>([]), [error, setError] = useState<string>(), [revision, refresh] = useState(0);
  useEffect(() => host.onReset(() => { setSpecs([]); setMap(undefined); setFiles([]); refresh(n => n + 1); }), [host]);
  useEffect(() => {
    setMap(undefined); setFiles([]); setError(undefined);
    if (!healthy) { setSpecs([]); return; }
    let live = true;
    void host.call("listSpecs", {}, SpecList).then(result => { if (!live) return; if (result.ok) setSpecs(result.value.specs); else setError(result.error.message); });
    const changes = async () => {
      const result = await host.call("listChanges", { params: { id: sessionId } }, SessionChanges);
      if (!live) return;
      if (result.ok && result.value.sessionId === sessionId) setFiles([...new Set(result.value.turns.flatMap(turn => turn.files.map(file => file.path)))]);
      else setError(result.ok ? t("Change ownership could not be verified.") : result.error.message);
    };
    void changes();
    const stop = host.subscribe(["turn.completed", "turn.failed", "turn.stopped", "review.changed", "config.changed"], event => { if ((typeof event.data === "object" && event.data !== null && "sessionId" in event.data && event.data.sessionId === sessionId) || event.type === "config.changed") refresh(n => n + 1); });
    return () => { live = false; stop(); };
  }, [host, sessionId, healthy, revision]);
  useEffect(() => {
    setMap(undefined);
    const spec = specs.find(item => `${item.root}/${item.id}` === selected);
    if (!spec || !healthy) return;
    let live = true;
    void host.call("getSpecMap", { params: { id: spec.id }, query: { root: spec.root, limit: 200 } }, SpecMapSnapshot).then(result => {
      if (!live) return;
      if (result.ok && result.value.spec === spec.id && result.value.root === spec.root) setMap(result.value);
      else setError(result.ok ? t("Spec source could not be verified.") : result.error.message);
    });
    return () => { live = false; };
  }, [host, selected, specs, healthy, revision]);
  return <>{error ? <p role="status">{error}</p> : null}<label>{t("Spec")}<select value={selected} onChange={event => setSelected(event.target.value)}><option value="">{t("Choose a spec")}</option>{specs.map(spec => <option key={`${spec.root}/${spec.id}`} value={`${spec.root}/${spec.id}`}>{spec.root}/{spec.id}</option>)}</select></label>
    <h3>{t("Tasks")}</h3>{map ? <><ul>{map.nodes.filter(node => node.kind === "task").map(node => <li key={node.id}>{node.label} · {node.state}</li>)}</ul>{map.omitted.nodes ? <p>{t("Some nodes are omitted. Open Spec Map for a filtered view.")}</p> : null}</> : <p>{t("Select a spec to inspect its declared tasks.")}</p>}
    <h3>{t("Changed files")}</h3>{files.length ? <ul>{files.map(file => <li key={file}>{file}</li>)}</ul> : <p>{t("No recorded file changes.")}</p>}
    <button type="button" onClick={() => host.command("mermaide.changes.focus")}>{t("Review changes")}</button></>;
}
