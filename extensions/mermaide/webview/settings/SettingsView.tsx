// The provider settings markup (design: "Onboarding and settings"): add a key, check it by
// listing the provider's models, and choose a role preset. Presentational: state comes in as props.
import type { PresetList, ProviderCheck, ProviderEntry, RoleConfig } from "@mermaide/protocol";
import { useState } from "react";
import { Badge, Button, ProgressRing, TextField } from "../shared/controls.tsx";
import { valueOf } from "../shared/events.ts";
import { t } from "../shared/l10n.ts";

export interface SettingsViewProps {
  readonly providers: readonly ProviderEntry[] | undefined;
  readonly presets: PresetList["presets"] | undefined;
  readonly roles: RoleConfig | undefined;
  /** Provider ids with a request in flight. */
  readonly busy: ReadonlySet<string>;
  readonly checks: Readonly<Record<string, ProviderCheck>>;
  /** The OS keychain is locked: nothing can be stored or read until the user unlocks it. */
  readonly locked: boolean;
  readonly error: string | undefined;
  readonly status: string | undefined;
  readonly onSaveKey: (provider: ProviderEntry, key: string) => void;
  readonly onRemoveKey: (provider: ProviderEntry) => void;
  readonly onCheck: (provider: ProviderEntry) => void;
  readonly onApplyPreset: (presetId: string) => void;
  readonly onRetry: () => void;
}

function credentialLabel(entry: ProviderEntry): string {
  switch (entry.credential) {
    case "keychain":
      return t("Key stored");
    case "env":
      return t("Key from {0}", entry.env.join(", "));
    case "not_needed":
      return t("Local, no key needed");
    case "missing":
      return t("No key");
    default: {
      const _exhaustive: never = entry.credential;
      return _exhaustive;
    }
  }
}

function checkText(check: ProviderCheck): string {
  if (check.status === "ok") return t("Works: {0} models available ({1}).", check.models, check.sample.join(", "));
  switch (check.reason) {
    case "no_key":
      return t("Add a key first.");
    case "unauthorized":
      return t("The provider rejected this key. {0}", check.message);
    case "unreachable":
      return t("Couldn't reach the provider. {0}", check.message);
    case "bad_response":
      return t("The provider's answer wasn't a model list. {0}", check.message);
    case "unsupported":
      return t("Mermaide can't check this provider's key by listing models yet. The key is used on the first model call. {0}", check.message);
    default: {
      const _exhaustive: never = check.reason;
      return _exhaustive;
    }
  }
}

function ProviderRow({ entry, busy, check, disabled, onSaveKey, onRemoveKey, onCheck }: {
  readonly entry: ProviderEntry;
  readonly busy: boolean;
  readonly check: ProviderCheck | undefined;
  readonly disabled: boolean;
  readonly onSaveKey: SettingsViewProps["onSaveKey"];
  readonly onRemoveKey: SettingsViewProps["onRemoveKey"];
  readonly onCheck: SettingsViewProps["onCheck"];
}) {
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState("");
  const inputId = `key-${entry.id}`;
  return (
    <tr>
      <th scope="row">
        {entry.name}
        <div className="hint">{t("{0} models in the catalog", entry.models)}</div>
      </th>
      <td>
        <Badge variant={entry.credential === "missing" ? "counter" : "default"}>{credentialLabel(entry)}</Badge>
      </td>
      <td className="check" aria-live="polite">
        {busy ? <ProgressRing aria-label={t("Working")} /> : check ? <span className={check.status === "ok" ? "ok" : undefined}>{checkText(check)}</span> : null}
      </td>
      <td>
        {editing ? (
          <form
            className="row-actions"
            onSubmit={(event) => {
              event.preventDefault();
              if (key.trim() === "") return;
              onSaveKey(entry, key.trim());
              setKey("");
              setEditing(false);
            }}
          >
            <label className="visually-hidden" htmlFor={inputId}>
              {t("API key for {0}", entry.name)}
            </label>
            <TextField id={inputId} type="password" value={key} autocomplete="off" placeholder={t("Paste the API key")} onInput={(event) => setKey(valueOf(event))} />
            <Button type="submit" disabled={disabled || key.trim() === ""}>
              {t("Save")}
            </Button>
            <Button secondary onClick={() => { setKey(""); setEditing(false); }}>
              {t("Cancel")}
            </Button>
          </form>
        ) : (
          <div className="row-actions">
            {entry.local ? null : (
              <Button secondary disabled={disabled} onClick={() => setEditing(true)}>
                {entry.credential === "keychain" ? t("Replace key") : t("Add key")}
              </Button>
            )}
            <Button secondary disabled={disabled || busy} onClick={() => onCheck(entry)}>
              {entry.local ? t("Check connection") : t("Check key")}
            </Button>
            {entry.credential === "keychain" ? (
              <Button secondary disabled={disabled || busy} onClick={() => onRemoveKey(entry)}>
                {t("Remove key")}
              </Button>
            ) : null}
          </div>
        )}
      </td>
    </tr>
  );
}

export function SettingsView(props: SettingsViewProps) {
  const { providers, presets, roles } = props;
  const chains = roles?.effective ?? roles?.roles;
  const hasWorkspace = Object.values(roles?.sources ?? {}).includes("workspace");
  return (
    <main>
      <h1>{t("Models and providers")}</h1>
      <p className="hint">{t("Keys are stored in your system keychain by the Agent Core and never shown again. Checking a key lists the provider's models, which costs nothing.")}</p>
      <div aria-live="polite">
        {props.locked ? (
          <div className="notice" role="alert">
            {t("Your system keychain is locked, so keys can't be read or saved. Unlock it (for example by signing in to your keychain), then retry.")}{" "}
            <Button onClick={props.onRetry}>{t("Retry")}</Button>
          </div>
        ) : null}
        {props.error ? (
          <div className="error" role="alert">
            {props.error}
          </div>
        ) : null}
        {props.status ? <p className="hint">{props.status}</p> : null}
      </div>
      <h2>{t("Providers")}</h2>
      {providers ? (
        <div className="table-wrap" tabIndex={0} role="region" aria-label={t("Providers")}>
          <table>
            <caption className="visually-hidden">{t("Providers")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("Provider")}</th>
                <th scope="col">{t("Key")}</th>
                <th scope="col">{t("Check")}</th>
                <th scope="col">
                  <span className="visually-hidden">{t("Actions")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {providers.map((entry) => (
                <ProviderRow
                  key={entry.id}
                  entry={entry}
                  busy={props.busy.has(entry.id)}
                  check={props.checks[entry.id]}
                  disabled={props.locked}
                  onSaveKey={props.onSaveKey}
                  onRemoveKey={props.onRemoveKey}
                  onCheck={props.onCheck}
                />
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <ProgressRing aria-label={t("Loading")} />
      )}
      <h2>{t("Role preset")}</h2>
      <p className="hint">{t("A preset sets which models each role tries, in order. Presets are starting points, not tested results. Models without a key are skipped.")}</p>
      {presets ? (
        <ul className="presets">
          {presets.map((preset) => (
            <li key={preset.id}>
              <strong>{preset.label}</strong> <span className="hint">{preset.summary}</span>{" "}
              <Button secondary onClick={() => props.onApplyPreset(preset.id)} aria-label={t("Use the {0} preset", preset.label)}>
                {t("Use")}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <h2>{t("Roles now")}</h2>
      {roles && chains && Object.keys(chains).length > 0 ? (
        <div className="table-wrap" tabIndex={0} role="region" aria-label={t("Roles now")}>
          <table>
            <caption>{hasWorkspace ? t("Configured chains include reviewed workspace overrides. Each role uses the first model it has a key for.") : t("From ~/.mermaide/models.yaml. Each role uses the first model it has a key for.")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("Role")}</th>
                <th scope="col">{t("Uses")}</th>
                <th scope="col">{t("Chain")}</th>
                {hasWorkspace ? <th scope="col">{t("Source")}</th> : null}
              </tr>
            </thead>
            <tbody>
              {Object.entries(chains).map(([role, chain]) => (
                <tr key={role}>
                  <th scope="row">{role}</th>
                  <td>{roles.resolved[role] ?? t("No usable model: add a key for one of these")}</td>
                  <td>{chain.join(" → ")}</td>
                  {hasWorkspace ? <td>{roles.sources?.[role] === "workspace" ? t("Workspace") : t("User")}</td> : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="hint">{t("No roles yet. Pick a preset above.")}</p>
      )}
    </main>
  );
}
