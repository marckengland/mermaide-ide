// The Privacy page's state: loads local-only mode and the network activity through the host,
// changes local-only mode through the host (which writes the settings, then the Core), and
// refreshes when the Core restarts.
import { EgressLogPage, NetworkMode, NetworkModeResult } from "@mermaide/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import type { HostChannel } from "../shared/host.ts";
import { t } from "../shared/l10n.ts";
import { activityQuery, DEFAULT_FILTERS, type ActivityFilters } from "./model.ts";
import { PrivacyView, type ActivityState } from "./PrivacyView.tsx";

/** Module-level, so the default clock is the same function on every render (it's a hook dependency). */
const systemNow = (): Date => new Date();

export function PrivacyApp({ host, now = systemNow }: { readonly host: HostChannel; readonly now?: () => Date }) {
  const [network, setNetwork] = useState<NetworkMode>();
  const [networkBusy, setNetworkBusy] = useState(false);
  const [networkStatus, setNetworkStatus] = useState<string>();
  const [networkError, setNetworkError] = useState<string>();
  const [filters, setFilters] = useState<ActivityFilters>(DEFAULT_FILTERS);
  const [activity, setActivity] = useState<ActivityState>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const generation = useRef(0);

  const loadNetwork = useCallback(async () => {
    const mode = await host.call("getNetworkMode", {}, NetworkMode);
    if (mode.ok) {
      setNetwork(mode.value);
      setNetworkError(undefined);
    } else setNetworkError(t("Local-only mode couldn't be read: {0}", mode.error.message));
  }, [host]);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    setLoading(true);
    const page = await host.call("getEgressLog", { query: activityQuery(filters, now()) }, EgressLogPage);
    // A slower, older load must not overwrite a newer one.
    if (mine !== generation.current) return;
    setLoading(false);
    if (!page.ok) {
      setError(t("Network activity couldn't be loaded: {0}", page.error.message));
      return;
    }
    setError(undefined);
    setActivity({ records: page.value.records, summary: page.value.summary ?? [], summaryComplete: page.value.summaryComplete, malformed: page.value.malformed, nextCursor: page.value.nextCursor });
  }, [host, filters, now]);

  const loadOlder = useCallback(async () => {
    const cursor = activity?.nextCursor;
    if (cursor === null || cursor === undefined) return;
    const mine = ++generation.current;
    setLoading(true);
    const page = await host.call("getEgressLog", { query: activityQuery(filters, now(), { cursor }) }, EgressLogPage);
    if (mine !== generation.current) return;
    setLoading(false);
    if (!page.ok) {
      setError(t("Network activity couldn't be loaded: {0}", page.error.message));
      return;
    }
    setError(undefined);
    setActivity((current) => (current ? { ...current, records: [...current.records, ...page.value.records], malformed: current.malformed + page.value.malformed, nextCursor: page.value.nextCursor } : current));
  }, [host, filters, now, activity?.nextCursor]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    void loadNetwork();
    const stops = [
      host.onStatus((state) => {
        if (state.kind !== "healthy") return;
        void loadNetwork();
        void loadRef.current();
      }),
      host.onReset(() => void loadRef.current()),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }, [host, loadNetwork]);

  const change = useCallback(
    async (next: NetworkMode) => {
      setNetworkBusy(true);
      setNetworkError(undefined);
      setNetworkStatus(undefined);
      const result = await host.setNetwork(next);
      setNetworkBusy(false);
      if (!result.ok) {
        setNetworkError(t("Local-only mode wasn't changed: {0}", result.error.message));
        void loadNetwork();
        return;
      }
      const parsed = NetworkModeResult.safeParse(result.value);
      if (!parsed.success) {
        void loadNetwork();
        return;
      }
      setNetwork(parsed.data.mode);
      const { localOnly } = parsed.data.mode;
      const changed = localOnly !== network?.localOnly;
      setNetworkStatus(
        changed
          ? localOnly
            ? parsed.data.cut > 0
              ? t("Local-only mode is on. {0} open connections to other hosts were closed.", parsed.data.cut)
              : t("Local-only mode is on.")
            : t("Local-only mode is off.")
          : t("The allowed hosts were saved."),
      );
      void load();
    },
    [host, loadNetwork, load, network?.localOnly],
  );

  return (
    <PrivacyView
      network={network}
      networkBusy={networkBusy}
      networkStatus={networkStatus}
      networkError={networkError}
      filters={filters}
      activity={activity}
      loading={loading}
      error={error}
      onLocalOnly={(localOnly) => network && void change({ localOnly, allowHosts: network.allowHosts })}
      onAllowHosts={(allowHosts) => network && void change({ localOnly: network.localOnly, allowHosts: [...allowHosts] })}
      onFilters={(patch) => setFilters((current) => ({ ...current, ...patch }))}
      onRefresh={() => void load()}
      onLoadOlder={() => void loadOlder()}
    />
  );
}
