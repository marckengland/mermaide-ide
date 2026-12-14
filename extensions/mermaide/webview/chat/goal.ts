import { useEffect, useState } from "react";
import { SessionGoalStatus, SessionGoal, SessionId, SESSION_GOAL_EVENT } from "@mermaide/protocol";
import type { HostChannel } from "../shared/host.ts";

export type GoalEntry = { readonly kind: "ready"; readonly goal: SessionGoal } | { readonly kind: "none" | "loading" | "unavailable" };
export function useGoalStatus(host: HostChannel, session: string | null, healthy: boolean, reloads: number): GoalEntry {
  const key = JSON.stringify([session, healthy, reloads]);
  const [loaded, setLoaded] = useState<{ key: string; entry: GoalEntry }>();
  useEffect(() => {
    const id = SessionId.safeParse(session);
    if (!id.success || !healthy) return;
    let live = true, revision = 0;
    const stop = host.subscribe([SESSION_GOAL_EVENT], (event) => {
      const goal = SessionGoal.safeParse(event.data);
      if (!live || !goal.success || goal.data.sessionId !== session) return;
      revision++; setLoaded({ key, entry: { kind: "ready", goal: goal.data } });
    });
    const initial = revision;
    void host.call("getSessionGoal", { params: { id: id.data } }, SessionGoalStatus).then((result) => {
      if (!live || revision !== initial) return;
      const goal = result.ok ? result.value.goal : undefined;
      const entry: GoalEntry = goal === null ? { kind: "none" } : goal?.sessionId === session ? { kind: "ready", goal } : { kind: "unavailable" };
      setLoaded({ key, entry });
    }).catch(() => { if (live && revision === initial) setLoaded({ key, entry: { kind: "unavailable" } }); });
    return () => { live = false; stop(); };
  }, [host, session, healthy, key]);
  if (!session) return { kind: "none" };
  if (!healthy) return { kind: "unavailable" };
  return loaded?.key === key ? loaded.entry : { kind: "loading" };
}
