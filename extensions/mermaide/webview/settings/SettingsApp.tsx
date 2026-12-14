// Provider settings state: loads providers, presets, and roles through the host, and handles a
// locked keychain (HTTP 423) with an unlock prompt and a retry of the last action.
import { PresetList, ProviderCheck, ProviderList, RoleConfig, SecretDeleted, SecretStored, type ProviderEntry } from "@mermaide/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CallResult, HostChannel } from "../shared/host.ts";
import { t } from "../shared/l10n.ts";
import { SettingsView } from "./SettingsView.tsx";

export function SettingsApp({ host }: { readonly host: HostChannel }) {
  const [providers, setProviders] = useState<ProviderEntry[]>();
  const [presets, setPresets] = useState<PresetList["presets"]>();
  const [roles, setRoles] = useState<RoleConfig>();
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [checks, setChecks] = useState<Record<string, ProviderCheck>>({});
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();
  /** What to run again after the user unlocks the keychain. */
  const retry = useRef<() => Promise<void>>(async () => undefined);

  /** Turn a failed result into the view's state. Returns true when it succeeded. */
  const settle = useCallback(<T,>(result: CallResult<T>, again: () => Promise<void>): result is { ok: true; value: T } => {
    if (result.ok) return true;
    if (result.error.status === 423) {
      retry.current = again;
      setLocked(true);
    } else setError(result.error.message);
    return false;
  }, []);

  const load = useCallback(async () => {
    setError(undefined);
    const [listed, presetList, roleConfig] = await Promise.all([host.call("listProviders", {}, ProviderList), host.call("listPresets", {}, PresetList), host.call("getRoles", {}, RoleConfig)]);
    if (settle(listed, load)) {
      setProviders(listed.value.providers);
      setLocked(false);
    }
    if (settle(presetList, load)) setPresets(presetList.value.presets);
    if (settle(roleConfig, load)) setRoles(roleConfig.value);
  }, [host, settle]);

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

  const check = useCallback(
    (entry: ProviderEntry): Promise<void> =>
      withBusy(entry.id, async () => {
        const result = await host.call("checkProvider", { params: { id: entry.id } }, ProviderCheck);
        if (settle(result, () => check(entry))) {
          setLocked(false);
          setChecks((current) => ({ ...current, [entry.id]: result.value }));
        }
      }),
    [host, settle, withBusy],
  );

  const saveKey = useCallback(
    (entry: ProviderEntry, key: string): Promise<void> =>
      withBusy(entry.id, async () => {
        setError(undefined);
        const stored = await host.call("putSecret", { params: { name: entry.secretName }, body: { value: key } }, SecretStored);
        if (!settle(stored, () => saveKey(entry, key))) return;
        setLocked(false);
        setStatus(t("Saved the key for {0}. Checking it…", entry.name));
        await load();
        const result = await host.call("checkProvider", { params: { id: entry.id } }, ProviderCheck);
        if (settle(result, () => check(entry))) setChecks((current) => ({ ...current, [entry.id]: result.value }));
        setStatus(undefined);
      }),
    [host, settle, withBusy, load, check],
  );

  const removeKey = useCallback(
    (entry: ProviderEntry): Promise<void> =>
      withBusy(entry.id, async () => {
        const removed = await host.call("deleteSecret", { params: { name: entry.secretName } }, SecretDeleted);
        if (!settle(removed, () => removeKey(entry))) return;
        setChecks((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== entry.id)));
        setStatus(t("Removed the key for {0}.", entry.name));
        await load();
      }),
    [host, settle, withBusy, load],
  );

  const applyPreset = useCallback(
    async (presetId: string): Promise<void> => {
      setError(undefined);
      const applied = await host.call("putRoles", { body: { preset: presetId } }, RoleConfig);
      if (!settle(applied, () => applyPreset(presetId))) return;
      setRoles(applied.value);
      const label = presets?.find((preset) => preset.id === presetId)?.label ?? presetId;
      setStatus(t("Now using the {0} preset.", label));
    },
    [host, settle, presets],
  );

  return (
    <SettingsView
      providers={providers}
      presets={presets}
      roles={roles}
      busy={busy}
      checks={checks}
      locked={locked}
      error={error}
      status={status}
      onSaveKey={(entry, key) => void saveKey(entry, key)}
      onRemoveKey={(entry) => void removeKey(entry)}
      onCheck={(entry) => void check(entry)}
      onApplyPreset={(id) => void applyPreset(id)}
      onRetry={() => {
        setLocked(false);
        void retry.current();
      }}
    />
  );
}
