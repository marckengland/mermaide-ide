import { useEffect, useState } from "react";
import { PromptContext, SESSION_CONTEXT_EVENT, SessionId, type PromptContext as Context } from "@mermaide/protocol";
import type { HostChannel } from "../shared/host.ts";

export type SessionContext = { readonly kind: "loading" } | { readonly kind: "unavailable" } | { readonly kind: "ready"; readonly context: Context };
interface LoadedContext { readonly key: string; readonly entry: SessionContext }

/** Refresh after request assembly; a session/reset/model change cannot reuse a prior gauge. */
export function useSessionContext(host: HostChannel, session: string | null, healthy: boolean, reloads: number, model: string | null): SessionContext {
  const key = JSON.stringify([session, model, reloads]);
  const [loaded, setLoaded] = useState<LoadedContext>();
  useEffect(() => {
    if (!session || !healthy) return;
    let live = true;
    let generation = 0;
    const load = async () => {
      const mine = ++generation;
      setLoaded({ key, entry: { kind: "loading" } });
      const result = await host.call("getPromptContext", { params: { id: session } }, PromptContext);
      if (!live || generation !== mine) return;
      setLoaded({ key, entry: result.ok && result.value.sessionId === session ? { kind: "ready", context: result.value } : { kind: "unavailable" } });
    };
    void load();
    const stop = host.subscribe([SESSION_CONTEXT_EVENT, "model.usage", "session.updated", "session.reverted"], (event) => {
      const data = event.data;
      const parsed = SessionId.safeParse(typeof data === "object" && data !== null && "sessionId" in data ? data.sessionId : undefined);
      if (parsed.success && parsed.data === session) void load();
    });
    return () => { live = false; stop(); };
  }, [host, session, healthy, key]);
  if (!session || !healthy) return { kind: "unavailable" };
  return loaded?.key === key ? loaded.entry : { kind: "loading" };
}
