import { BUGFIX_EVENT, SPEC_EVENT, SPEC_SOURCE_CHANGED_EVENT, TASK_EVENT, SpecList, SpecMapSnapshot, type SpecMapQuery, type SpecSummary } from "@mermaide/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import type { HostChannel } from "../shared/host.ts";
import { t } from "../shared/l10n.ts";
import { SpecMapView } from "./SpecMapView.tsx";

export interface SpecMapInitial { readonly spec: string; readonly query: SpecMapQuery }
const keyOf = (spec: SpecSummary) => `${spec.root}/${spec.id}`;

export function SpecMapApp({ host, initial }: { readonly host: HostChannel; readonly initial?: SpecMapInitial }) {
  const [specs, setSpecs] = useState<SpecSummary[]>([]);
  const [selection, setSelection] = useState("");
  const [query, setQuery] = useState<SpecMapQuery>(initial?.query ?? {});
  const [snapshot, setSnapshot] = useState<SpecMapSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [listed, setListed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const retryMap = useRef(false);
  const generation = useRef(0);
  const listGeneration = useRef(0);
  const currentSelection = useRef(selection);
  currentSelection.current = selection;
  const selected = specs.find((spec) => keyOf(spec) === selection);

  const loadSpecs = useCallback(async () => {
    const mine = ++listGeneration.current;
    const result = await host.call("listSpecs", {}, SpecList);
    if (mine !== listGeneration.current) return;
    setListed(true);
    if (!result.ok) {
      generation.current++;
      setLoading(false);
      setSnapshot(null);
      retryMap.current = true;
      setListError(t("Specs couldn't be loaded: {0}", result.error.message));
      return;
    }
    const list = result.value.specs;
    setSpecs(list);
    setListError(null);
    if (retryMap.current) { retryMap.current = false; void loadRef.current(); }
    const preferred = list.find((spec) => spec.id === initial?.spec && (initial.query.root === undefined || spec.root === initial.query.root));
    setSelection((current) => list.some((spec) => keyOf(spec) === current) ? current : keyOf(preferred ?? list[0] ?? { id: "", root: ".mermaide/specs", files: [] }));
    if (list.length === 0) { generation.current++; setSnapshot(null); setLoading(false); setSelection(""); }
  }, [host, initial]);

  const load = useCallback(async () => {
    if (!selected) return;
    const mine = ++generation.current;
    setLoading(true);
    setSnapshot(null);
    setError(null);
    const result = await host.call("getSpecMap", { params: { id: selected.id }, query: { ...query, root: selected.root } }, SpecMapSnapshot);
    if (mine !== generation.current || currentSelection.current !== keyOf(selected)) return;
    setLoading(false);
    if (!result.ok) { setError(t("Spec Map couldn't be loaded: {0}", result.error.message)); return; }
    if (result.value.spec !== selected.id || result.value.root !== selected.root) { setError(t("The Core returned a map for another spec.")); return; }
    setSnapshot(result.value);
  }, [host, selected?.id, selected?.root, query]);

  const loadRef = useRef(load);
  loadRef.current = load;
  const listRef = useRef(loadSpecs);
  listRef.current = loadSpecs;
  useEffect(() => { void loadSpecs(); return () => { listGeneration.current++; generation.current++; }; }, [loadSpecs]);
  useEffect(() => { void load(); return () => { generation.current++; }; }, [load]);
  useEffect(() => {
    const refresh = () => { void listRef.current(); void loadRef.current(); };
    let sourceReload: ReturnType<typeof setTimeout> | undefined;
    const onSourceChange = () => {
      if (!currentSelection.current) return;
      // Hide the snapshot immediately and drop responses started before the change.
      generation.current++;
      setSnapshot(null);
      setLoading(true);
      clearTimeout(sourceReload);
      sourceReload = setTimeout(() => void loadRef.current(), 150);
    };
    const stops = [
      host.onReset(refresh),
      host.onStatus((state) => { if (state.kind === "healthy") refresh(); }),
      host.subscribe([SPEC_EVENT, TASK_EVENT, BUGFIX_EVENT, SPEC_SOURCE_CHANGED_EVENT], (event) => {
        if (event.type === SPEC_SOURCE_CHANGED_EVENT) onSourceChange();
        else refresh();
      }),
    ];
    return () => {
      clearTimeout(sourceReload);
      for (const stop of stops) stop();
    };
  }, [host]);

  const open = async (targetId: string) => {
    if (!selected || !snapshot || loading || error) return;
    if (!host.openSpecMapTarget) { setSnapshot(null); setError(t("Source navigation is unavailable in this host.")); return; }
    const mine = generation.current;
    const result = await host.openSpecMapTarget({ spec: selected.id, query: { ...query, root: selected.root }, snapshotId: snapshot.snapshotId, targetId });
    if (mine !== generation.current || currentSelection.current !== keyOf(selected)) return;
    if (!result.ok) { setSnapshot(null); setError(t("The target couldn't be opened: {0}", result.error.message)); }
  };
  return <main className="panel spec-map-panel">
    <h1>{t("Spec Map")}</h1>
    {specs.length > 0 ? <label className="field"><span>{t("Spec")}</span><select aria-label={t("Spec")} value={selection} onChange={(event) => {
      generation.current++;
      setSnapshot(null);
      setSelection(event.currentTarget.value);
      setQuery(query.limit === undefined ? {} : { limit: query.limit });
    }}>{specs.map((spec) => <option key={keyOf(spec)} value={keyOf(spec)}>{keyOf(spec)}</option>)}</select></label> : null}
    {listed && specs.length === 0 && !error && !listError ? <p>{t("No specs are available.")}</p> : null}
    {!listed ? <p role="status">{t("Loading specs…")}</p> : null}
    {selected ? <SpecMapView key={selection} snapshot={snapshot} query={{ ...query, root: selected.root }} onQuery={setQuery} onOpen={(target) => void open(target)} onRefresh={() => { if (listError) void loadSpecs(); else void load(); }} loading={loading} error={listError ?? error} /> : listError || error ? <p role="alert">{listError ?? error}</p> : null}
  </main>;
}
