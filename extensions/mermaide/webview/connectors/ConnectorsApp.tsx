// Connectors settings state: loads the connectors and the sync conflicts through the host, sets
// modes, runs Import once, and resolves conflicts. Reloads when the Core comes back.
import { ConnectorList, ConnectorModeResult, SyncConflictList, type ConnectorImport, type ConnectorMode, type SyncConflictView } from "@mermaide/protocol";
import { useCallback, useEffect, useState } from "react";
import type { CallResult, HostChannel } from "../shared/host.ts";
import { t } from "../shared/l10n.ts";
import { connectorName, ConnectorsView, importSummary, modeLabel, type ConflictPick } from "./ConnectorsView.tsx";

export function ConnectorsApp({ host }: { readonly host: HostChannel }) {
  const [list, setList] = useState<ConnectorList>();
  const [conflicts, setConflicts] = useState<SyncConflictView[]>();
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();
  const [imported, setImported] = useState<ConnectorImport>();
  const [openConflict, setOpenConflict] = useState<string>();
  const [picks, setPicks] = useState<Record<number, ConflictPick>>({});

  const load = useCallback(async () => {
    setError(undefined);
    const [listed, found] = await Promise.all([host.call("listConnectors", {}, ConnectorList), host.call("listConnectorConflicts", {}, SyncConflictList)]);
    if (listed.ok) setList(listed.value);
    else setError(listed.error.message);
    if (found.ok) setConflicts(found.value.conflicts);
    else setError(found.error.message);
  }, [host]);

  useEffect(() => {
    void load();
    return host.onStatus((state) => {
      if (state.kind === "healthy") void load();
    });
  }, [host, load]);

  const withBusy = useCallback(async (id: string, run: () => Promise<void>) => {
    setBusy((current) => new Set([...current, id]));
    try {
      await run();
    } finally {
      setBusy((current) => new Set([...current].filter((entry) => entry !== id)));
    }
  }, []);

  const applied = useCallback(
    async (result: CallResult<ConnectorModeResult>, done: string) => {
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setList(result.value.connectors);
      setImported(result.value.imported ?? undefined);
      setStatus(result.value.imported ? importSummary(result.value.imported) : done);
      const found = await host.call("listConnectorConflicts", {}, SyncConflictList);
      if (found.ok) setConflicts(found.value.conflicts);
    },
    [host],
  );

  const onMode = useCallback(
    (connector: string, mode: ConnectorMode) =>
      void withBusy(connector, async () => {
        setError(undefined);
        const result = await host.call("putConnectorMode", { params: { id: connector }, body: { mode } }, ConnectorModeResult);
        await applied(result, t("{0} is set to {1}.", connectorName(connector), modeLabel(mode)));
      }),
    [host, withBusy, applied],
  );

  const onImport = useCallback(
    (connector: string) =>
      void withBusy(connector, async () => {
        setError(undefined);
        const result = await host.call("importConnector", { params: { id: connector } }, ConnectorModeResult);
        await applied(result, "");
      }),
    [host, withBusy, applied],
  );

  const onResolve = useCallback(
    (id: string, resolution: { readonly take: "mermaide" | "tool" } | { readonly take: "merged"; readonly content: string }) =>
      void withBusy(id, async () => {
        setError(undefined);
        const result = await host.call("resolveConnectorConflict", { body: { id, ...resolution } }, SyncConflictList);
        if (!result.ok) {
          setError(result.error.message);
          return;
        }
        setConflicts(result.value.conflicts);
        setOpenConflict(undefined);
        setPicks({});
        setStatus(t("Resolved. Both copies now match."));
        const listed = await host.call("listConnectors", {}, ConnectorList);
        if (listed.ok) setList(listed.value);
      }),
    [host, withBusy],
  );

  return (
    <ConnectorsView
      list={list}
      conflicts={conflicts}
      busy={busy}
      error={error}
      status={status}
      imported={imported}
      openConflict={openConflict}
      picks={picks}
      onMode={onMode}
      onImport={onImport}
      onRefresh={() => void load()}
      onOpenConflict={(id) => {
        setOpenConflict(id);
        setPicks({});
      }}
      onPick={(chunk, pick) => setPicks((current) => ({ ...current, [chunk]: pick }))}
      onResolve={onResolve}
    />
  );
}
