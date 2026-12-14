// The guided hook form's state: loads the hooks through the host (for editing and matcher
// suggestions), validates each change against the hooks schema, and saves through the Core,
// which checks the schema again and writes the file. Reloads when the Core comes back.
import { HookChangeResult, HookList } from "@mermaide/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { HostChannel } from "../shared/host.ts";
import { t } from "../shared/l10n.ts";
import { EMPTY_FORM, entryFrom, formFrom, HookFormView, type HookFormState } from "./HookFormView.tsx";
import { entryIssues, SCHEMA_TRIGGERS } from "./validate.ts";

export function HooksApp({ host }: { readonly host: HostChannel }) {
  const [list, setList] = useState<HookList>();
  const [state, setState] = useState<HookFormState>(EMPTY_FORM);
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();

  const load = useCallback(async () => {
    const listed = await host.call("listHooks", {}, HookList);
    if (listed.ok) setList(listed.value);
    else setError(listed.error.message);
  }, [host]);

  useEffect(() => {
    void load();
    return host.onStatus((core) => {
      if (core.kind === "healthy") void load();
    });
  }, [host, load]);

  const issues = useMemo(() => entryIssues(entryFrom(state)), [state]);

  const onSave = useCallback(async () => {
    setTouched(new Set(["*"]));
    setStatus(undefined);
    if (issues.length > 0) {
      setError(t("Fix the fields marked above, then save again."));
      return;
    }
    setError(undefined);
    setBusy(true);
    try {
      const hook = entryFrom(state);
      const body = state.editing ? { op: "update", id: state.editing, hook } : { op: "create", scope: state.scope, ...(state.file.trim() ? { file: state.file.trim() } : {}), hook };
      const result = await host.call("changeHooks", { body }, HookChangeResult);
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setList(result.value.list);
      setStatus(t("Saved {0} to {1}. It applies now, without a restart.", String(hook.name), result.value.file));
      // After an edit the form stays on the hook (its id may change with its name); after a create it's empty again.
      const saved = state.editing ? result.value.list.hooks.find((entry) => entry.id === result.value.id) : undefined;
      setState(saved ? formFrom(saved) : EMPTY_FORM);
      setTouched(new Set());
    } finally {
      setBusy(false);
    }
  }, [host, issues, state]);

  return (
    <HookFormView
      list={list}
      state={state}
      issues={issues}
      touched={touched}
      busy={busy}
      error={error}
      status={status}
      triggers={SCHEMA_TRIGGERS}
      onChange={(patch) => setState((current) => ({ ...current, ...patch }))}
      onTouch={(field) => setTouched((current) => new Set([...current, field]))}
      onEdit={(id) => {
        const hook = id ? list?.hooks.find((entry) => entry.id === id) : undefined;
        setState(hook ? formFrom(hook) : EMPTY_FORM);
        setTouched(new Set());
        setStatus(undefined);
        setError(undefined);
      }}
      onSave={() => void onSave()}
    />
  );
}
