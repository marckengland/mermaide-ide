import { createContext, useEffect, useRef, useState } from "react";
import { DecisionPage, type DecisionWithFeedback } from "@mermaide/protocol";
import type { HostChannel } from "../shared/host.ts";
import { t } from "../shared/l10n.ts";

export const ChatDecisionsContext = createContext<{ readonly host: HostChannel; readonly sessionId: string; readonly records: readonly DecisionWithFeedback[] } | null>(null);

/** Hydration is read-only. Every page stays bound to the selected session and Core generation. */
export function useSessionDecisions(host: HostChannel, sessionId: string | null, healthy: boolean, reloads: number) {
  const key = JSON.stringify([sessionId, healthy, reloads]);
  const [loaded, setLoaded] = useState<{ key: string; records: readonly DecisionWithFeedback[]; loading: boolean; error?: string }>();
  const generation = useRef(0);
  useEffect(() => {
    if (!sessionId || !healthy) return;
    let live = true;
    const load = async () => {
      if (!live) return;
      const mine = ++generation.current;
      let records: DecisionWithFeedback[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      setLoaded({ key, records, loading: true });
      try {
        do {
          const result = await host.call("getDecisions", { query: { sessionId, limit: 100, ...(cursor ? { cursor } : {}) } }, DecisionPage);
          if (!live || mine !== generation.current) return;
          if (!result.ok) { setLoaded({ key, records, loading: false, error: result.error.message }); return; }
          const owned = result.value.records.filter(row => row.sessionId === sessionId);
          records = [...records, ...owned.filter(row => !records.some(old => old.id === row.id))];
          const next = result.value.nextCursor;
          if (next && seen.has(next)) throw new Error("Repeated decision cursor");
          if (next) seen.add(next);
          cursor = next ?? undefined;
          setLoaded({ key, records, loading: cursor !== undefined });
        } while (cursor);
      } catch { if (live && mine === generation.current) setLoaded({ key, records, loading: false, error: t("Message decisions could not be loaded.") }); }
    };
    void load();
    const stops = [host.onReset(() => void load()), host.subscribe(["decision.recorded"], event => {
      if (typeof event.data === "object" && event.data !== null && "sessionId" in event.data && event.data.sessionId === sessionId) void load();
    })];
    return () => { live = false; generation.current++; stops.forEach(stop => stop()); };
  }, [host, sessionId, healthy, key]);
  return loaded?.key === key ? loaded : { records: [], loading: !!sessionId && healthy, error: undefined };
}
