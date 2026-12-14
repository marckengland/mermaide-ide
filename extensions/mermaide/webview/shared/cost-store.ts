// A store of live cost figures and receipts, fed by the host (R15.4). A view tracks the scopes
// it shows (the chat header tracks the current task, the Usage panel the receipt it opened),
// and the store refetches them from the Core when a model call finishes (`model.usage`), when
// events were missed, and when the Core comes back. Figures always come from the Core's
// rollups of provider-reported usage; the store never adds up event payloads itself.
import { UsageReport } from "@mermaide/protocol";
import { useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { buildReceipt, scopeKey, scopeQuery, type CostScope, type Receipt } from "./cost.ts";
import type { HostChannel } from "./host.ts";

/** One scope's figures: loading the first time, then the latest receipt (null: no calls yet) or why it failed. */
export type CostEntry =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly receipt: Receipt | null }
  | { readonly kind: "failed"; readonly status: number; readonly message: string; readonly previous: Receipt | null };

export interface CostState {
  readonly entries: Readonly<Record<string, CostEntry>>;
}

export interface CostStore {
  readonly store: StoreApi<CostState>;
  /** Keep a scope's figures current while it's shown. Returns the function that stops tracking it. */
  track(scope: CostScope): () => void;
  /** Refetch every tracked scope now. */
  refresh(): Promise<void>;
  dispose(): void;
}

/** Coalesce bursts of `model.usage` events (parallel sessions) into one refresh. */
const DEBOUNCE_MS = 300;

export function createCostStore(host: HostChannel, options: { readonly debounceMs?: number } = {}): CostStore {
  const store = createStore<CostState>()(() => ({ entries: {} }));
  const tracked = new Map<string, { readonly scope: CostScope; count: number }>();
  /** Per scope, so a slower older fetch never overwrites a newer one. */
  const generations = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const debounceMs = options.debounceMs ?? DEBOUNCE_MS;

  const set = (key: string, entry: CostEntry) => store.setState((state) => ({ entries: { ...state.entries, [key]: entry } }));
  const previousOf = (entry: CostEntry | undefined): Receipt | null => {
    if (!entry || entry.kind === "loading") return null;
    return entry.kind === "ready" ? entry.receipt : entry.previous;
  };

  const load = async (scope: CostScope): Promise<void> => {
    const key = scopeKey(scope);
    const mine = (generations.get(key) ?? 0) + 1;
    generations.set(key, mine);
    if (!store.getState().entries[key]) set(key, { kind: "loading" });
    const result = await host.call("getUsage", { query: { group: "model", scope: "all", ...scopeQuery(scope) } }, UsageReport);
    if (generations.get(key) !== mine || !tracked.has(key)) return;
    if (result.ok) set(key, { kind: "ready", receipt: buildReceipt(scope, result.value.rows) });
    else set(key, { kind: "failed", status: result.error.status, message: result.error.message, previous: previousOf(store.getState().entries[key]) });
  };

  const refresh = async () => {
    clearTimeout(timer);
    await Promise.all([...tracked.values()].map(({ scope }) => load(scope)));
  };
  const schedule = () => {
    if (tracked.size === 0) return;
    clearTimeout(timer);
    timer = setTimeout(() => void refresh(), debounceMs);
  };

  const stops = [
    host.subscribe(["model.usage"], schedule),
    host.onReset(schedule),
    host.onStatus((state) => {
      if (state.kind === "healthy") schedule();
    }),
  ];

  return {
    store,
    track(scope) {
      const key = scopeKey(scope);
      const existing = tracked.get(key);
      if (existing) existing.count++;
      else {
        tracked.set(key, { scope, count: 1 });
        void load(scope);
      }
      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        const entry = tracked.get(key);
        if (!entry || --entry.count > 0) return;
        tracked.delete(key);
        store.setState((state) => ({ entries: Object.fromEntries(Object.entries(state.entries).filter(([other]) => other !== key)) }));
      };
    },
    refresh,
    dispose() {
      clearTimeout(timer);
      for (const stop of stops) stop();
      tracked.clear();
    },
  };
}

/**
 * Track `scope` while the component is mounted and return its entry, re-rendering when it
 * changes. The chat header (task 3.1) calls this with the session's current task.
 */
export function useTrackedCost(costs: CostStore | undefined, scope: CostScope | undefined): CostEntry | undefined {
  const key = scope ? scopeKey(scope) : undefined;
  // Depend on the key, not the object, so a new scope object with the same id doesn't refetch.
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  useEffect(() => (costs && key && scopeRef.current ? costs.track(scopeRef.current) : undefined), [costs, key]);
  return useStore(costs?.store ?? EMPTY, (state) => (key ? state.entries[key] : undefined));
}

const EMPTY = createStore<CostState>()(() => ({ entries: {} }));

/** One cost store for a view's lifetime, disposed when it unmounts (also under StrictMode's double mount). */
export function useCostStore(host: HostChannel): CostStore | undefined {
  const [costs, setCosts] = useState<CostStore>();
  useEffect(() => {
    const created = createCostStore(host);
    setCosts(created);
    return () => created.dispose();
  }, [host]);
  return costs;
}
