// The Connectors settings markup (R32.2, R32.3, design: "Modes"): each connector's mode, what it
// found and loaded in the workspace and the user's folders, what it couldn't map, and two-way
// sync conflicts with a three-way diff. Presentational: state comes in as props.
import type { ConnectorImport, ConnectorList, ConnectorMode, ConnectorSummary, Diff3Chunk, SyncConflictView } from "@mermaide/protocol";
import { Badge, Button, Option, ProgressRing, Select } from "../shared/controls.tsx";
import { oneOf, valueOf } from "../shared/events.ts";
import { t } from "../shared/l10n.ts";

export type ConflictPick = "ours" | "theirs";

export interface ConnectorsViewProps {
  readonly list: ConnectorList | undefined;
  readonly conflicts: readonly SyncConflictView[] | undefined;
  /** Connector ids (or conflict ids) with a request in flight. */
  readonly busy: ReadonlySet<string>;
  readonly error: string | undefined;
  readonly status: string | undefined;
  /** The last import, whose skipped files are listed. */
  readonly imported: ConnectorImport | undefined;
  /** The conflict shown in the three-way diff, and the side picked for each of its conflicting chunks (by chunk index). */
  readonly openConflict: string | undefined;
  readonly picks: Readonly<Record<number, ConflictPick>>;
  readonly onMode: (connector: string, mode: ConnectorMode) => void;
  readonly onImport: (connector: string) => void;
  readonly onRefresh: () => void;
  readonly onOpenConflict: (id: string | undefined) => void;
  readonly onPick: (chunk: number, pick: ConflictPick) => void;
  readonly onResolve: (id: string, resolution: { readonly take: "mermaide" | "tool" } | { readonly take: "merged"; readonly content: string }) => void;
}

const NAMES: Readonly<Record<string, string>> = { kiro: "Kiro", "agents-md": "AGENTS.md" };
export const connectorName = (id: string): string => NAMES[id] ?? id;

export function modeLabel(mode: ConnectorMode): string {
  switch (mode) {
    case "off":
      return t("Off");
    case "read":
      return t("Read in place");
    case "import":
      return t("Import once");
    case "sync":
      return t("Two-way sync");
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }
}

const scopeLabel = (scope: "workspace" | "user"): string => (scope === "workspace" ? t("Workspace") : t("User"));
const MODES: readonly ConnectorMode[] = ["off", "read", "import", "sync"];

/** The merged text for a conflict with a side picked for every conflicting chunk; undefined until each has one. */
export function mergedText(conflict: SyncConflictView, picks: Readonly<Record<number, ConflictPick>>): string | undefined {
  const lines: string[] = [];
  for (const [index, chunk] of conflict.diff.chunks.entries()) {
    if (chunk.kind !== "conflict") {
      lines.push(...chunk.lines);
      continue;
    }
    const pick = picks[index];
    if (!pick) return undefined;
    lines.push(...(pick === "ours" ? chunk.ours : chunk.theirs));
  }
  const newline = (conflict.ours ?? "").endsWith("\n") || (conflict.theirs ?? "").endsWith("\n");
  return lines.length === 0 ? "" : lines.join("\n") + (newline ? "\n" : "");
}

function ScopeRows({ connector, busy, onMode, onImport }: { readonly connector: ConnectorSummary; readonly busy: boolean; readonly onMode: ConnectorsViewProps["onMode"]; readonly onImport: ConnectorsViewProps["onImport"] }) {
  const name = connectorName(connector.id);
  const selectable = connector.modes.filter((mode) => mode !== "import");
  return (
    <>
      {connector.scopes.map((scope, index) => (
        <tr key={scope.scope}>
          {index === 0 ? (
            <th scope="rowgroup" rowSpan={connector.scopes.length}>
              {name}
              {connector.conflicts > 0 ? (
                <div>
                  <Badge variant="counter">{connector.conflicts === 1 ? t("1 conflict") : t("{0} conflicts", connector.conflicts)}</Badge>
                </div>
              ) : null}
            </th>
          ) : null}
          <th scope="row">{scopeLabel(scope.scope)}</th>
          <td>{scope.detected ? t("Found") : t("Not found")}</td>
          <td>{scope.active === "off" ? t("Not loaded") : modeLabel(scope.active)}</td>
          <td>{scope.overridden > 0 ? t("{0} ({1} overridden by .mermaide)", scope.items, scope.overridden) : String(scope.items)}</td>
          <td>{scope.unmapped.length + scope.problems}</td>
          {index === 0 ? (
            <td rowSpan={connector.scopes.length}>
              <div className="row-actions">
                <Select
                  label={t("Mode for {0}", name)}
                  value={connector.mode === "import" ? "off" : connector.mode}
                  onChange={(event) => {
                    const mode = oneOf(valueOf(event), MODES);
                    if (mode && mode !== connector.mode) onMode(connector.id, mode);
                  }}
                >
                  {selectable.map((mode) => (
                    <Option key={mode} value={mode}>
                      {modeLabel(mode)}
                    </Option>
                  ))}
                </Select>
                {connector.modes.includes("import") ? (
                  <Button secondary disabled={busy || !connector.scopes.some((entry) => entry.detected)} onClick={() => onImport(connector.id)} aria-label={t("Import {0} once into .mermaide", name)}>
                    {t("Import once")}
                  </Button>
                ) : null}
                {busy ? <ProgressRing aria-label={t("Working")} /> : null}
              </div>
            </td>
          ) : null}
        </tr>
      ))}
    </>
  );
}

function Unmapped({ list }: { readonly list: ConnectorList }) {
  const entries = list.connectors.flatMap((connector) => connector.scopes.flatMap((scope) => scope.unmapped.map((entry) => ({ ...entry, scope: scope.scope }))));
  if (entries.length === 0) return <p className="hint">{t("Everything the connectors found maps to Mermaide config.")}</p>;
  return (
    <ul className="unmapped">
      {entries.map((entry, index) => (
        <li key={`${entry.path}:${index}`}>
          <strong>{connectorName(entry.connector)}</strong> <code>{entry.path}</code>
          <div className="hint">{entry.reason}</div>
        </li>
      ))}
    </ul>
  );
}

function Lines({ lines, label }: { readonly lines: readonly string[]; readonly label: string }) {
  return (
    <pre className="diff-lines" aria-label={label} tabIndex={0}>
      {lines.length === 0 ? <span className="hint">{t("(nothing)")}</span> : lines.join("\n")}
    </pre>
  );
}

function ChunkView({ chunk, index, conflict, pick, onPick }: { readonly chunk: Diff3Chunk; readonly index: number; readonly conflict: SyncConflictView; readonly pick: ConflictPick | undefined; readonly onPick: ConnectorsViewProps["onPick"] }) {
  const tool = connectorName(conflict.connector);
  switch (chunk.kind) {
    case "same":
      return <Lines lines={chunk.lines} label={t("Unchanged lines")} />;
    case "ours":
    case "theirs":
    case "both": {
      const who = chunk.kind === "ours" ? t("Changed in .mermaide only") : chunk.kind === "theirs" ? t("Changed in {0} only", tool) : t("Changed the same way on both sides");
      return (
        <div className="chunk changed">
          <div className="chunk-label">{who}</div>
          <Lines lines={chunk.lines} label={who} />
        </div>
      );
    }
    case "conflict": {
      const group = `pick-${index}`;
      return (
        <fieldset className="chunk conflict">
          <legend>{t("Conflict: both sides changed these lines")}</legend>
          <div className="three-way">
            <div>
              <div className="chunk-label">{conflict.diff.baseKnown ? t("Base (last sync)") : t("Base (unknown)")}</div>
              <Lines lines={chunk.base} label={t("Base lines")} />
            </div>
            <div>
              <label className="chunk-label">
                <input type="radio" name={group} checked={pick === "ours"} onChange={() => onPick(index, "ours")} /> {t("Keep .mermaide")}
              </label>
              <Lines lines={chunk.ours} label={t(".mermaide lines")} />
            </div>
            <div>
              <label className="chunk-label">
                <input type="radio" name={group} checked={pick === "theirs"} onChange={() => onPick(index, "theirs")} /> {t("Keep {0}", tool)}
              </label>
              <Lines lines={chunk.theirs} label={t("{0} lines", tool)} />
            </div>
          </div>
        </fieldset>
      );
    }
    default: {
      const _exhaustive: never = chunk;
      return _exhaustive;
    }
  }
}

function ConflictDiff({ conflict, picks, busy, onPick, onResolve, onClose }: { readonly conflict: SyncConflictView; readonly picks: ConnectorsViewProps["picks"]; readonly busy: boolean; readonly onPick: ConnectorsViewProps["onPick"]; readonly onResolve: ConnectorsViewProps["onResolve"]; readonly onClose: () => void }) {
  const tool = connectorName(conflict.connector);
  const merged = mergedText(conflict, picks);
  return (
    <section className="conflict-view" aria-labelledby="conflict-title">
      <h3 id="conflict-title">{t("Three-way diff: {0}", conflict.mermaidePath)}</h3>
      <p className="hint">
        {t(".mermaide: {0}", conflict.mermaidePath)}
        <br />
        {t("{0}: {1}", tool, conflict.toolPath)}
      </p>
      {conflict.diff.baseKnown ? null : <p className="notice">{t("These files differed before they were first synced, so there's no common base: every difference is a conflict.")}</p>}
      {conflict.ours === null ? <p className="notice">{t("The .mermaide copy was deleted.")}</p> : null}
      {conflict.theirs === null ? <p className="notice">{t("The {0} copy was deleted.", tool)}</p> : null}
      <div className="chunks">
        {conflict.diff.chunks.map((chunk, index) => (
          <ChunkView key={index} chunk={chunk} index={index} conflict={conflict} pick={picks[index]} onPick={onPick} />
        ))}
      </div>
      <div className="row-actions start">
        <Button disabled={busy || merged === undefined} onClick={() => merged !== undefined && onResolve(conflict.id, { take: "merged", content: merged })}>
          {t("Save the merge to both sides")}
        </Button>
        <Button secondary disabled={busy} onClick={() => onResolve(conflict.id, { take: "mermaide" })}>
          {conflict.ours === null ? t("Delete from both sides") : t("Use the .mermaide version")}
        </Button>
        <Button secondary disabled={busy} onClick={() => onResolve(conflict.id, { take: "tool" })}>
          {conflict.theirs === null ? t("Delete from both sides") : t("Use the {0} version", tool)}
        </Button>
        <Button secondary onClick={onClose}>
          {t("Close")}
        </Button>
      </div>
    </section>
  );
}

export function ConnectorsView(props: ConnectorsViewProps) {
  const { list, conflicts } = props;
  const open = conflicts?.find((conflict) => conflict.id === props.openConflict);
  return (
    <main>
      <h1>{t("Config connectors")}</h1>
      <p className="hint">{t("Connectors use other tools' config (like .kiro/ and AGENTS.md) next to .mermaide/. Read in place uses the files where they are and never changes them. Import once copies them into .mermaide/. Two-way sync keeps the workspace's copies in step both ways; your user folder stays read in place.")}</p>
      <div aria-live="polite">
        {props.error ? (
          <div className="error" role="alert">
            {props.error}
          </div>
        ) : null}
        {props.status ? <p className="hint">{props.status}</p> : null}
        {props.imported && props.imported.skipped.length > 0 ? (
          <ul className="skipped" aria-label={t("Not copied")}>
            {props.imported.skipped.map((file) => (
              <li key={file.from}>
                <code>{file.from}</code>
                <div className="hint">{file.reason}</div>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <div className="row-actions start">
        <Button secondary onClick={props.onRefresh}>
          {t("Refresh")}
        </Button>
      </div>
      <h2>{t("Connectors")}</h2>
      {list ? (
        <div className="table-wrap" tabIndex={0} role="region" aria-label={t("Connectors")}>
          <table>
            <caption className="visually-hidden">{t("Connectors")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("Connector")}</th>
                <th scope="col">{t("Folder")}</th>
                <th scope="col">{t("Files")}</th>
                <th scope="col">{t("Now")}</th>
                <th scope="col">{t("Items")}</th>
                <th scope="col">{t("Not mapped")}</th>
                <th scope="col">{t("Mode")}</th>
              </tr>
            </thead>
            {list.connectors.map((connector) => (
              <tbody key={connector.id}>
                <ScopeRows connector={connector} busy={props.busy.has(connector.id)} onMode={props.onMode} onImport={props.onImport} />
              </tbody>
            ))}
          </table>
        </div>
      ) : (
        <ProgressRing aria-label={t("Loading")} />
      )}
      <h2>{t("Not mapped")}</h2>
      <p className="hint">{t("Found in another tool's folder but not usable in Mermaide. Nothing here is dropped silently.")}</p>
      {list ? <Unmapped list={list} /> : null}
      <h2>{t("Sync conflicts")}</h2>
      {conflicts === undefined ? null : conflicts.length === 0 ? (
        <p className="hint">{t("No conflicts. When both sides change the same file, it waits here and neither copy is overwritten.")}</p>
      ) : (
        <ul className="conflicts">
          {conflicts.map((conflict) => (
            <li key={conflict.id}>
              <Button secondary onClick={() => props.onOpenConflict(conflict.id === props.openConflict ? undefined : conflict.id)}>
                {conflict.id === props.openConflict ? t("Hide") : t("Compare")}
              </Button>{" "}
              <code>{conflict.mermaidePath}</code>{" "}
              <span className="hint">{conflict.diff.conflicts === 1 ? t("1 conflicting part") : t("{0} conflicting parts", conflict.diff.conflicts)}</span>
            </li>
          ))}
        </ul>
      )}
      {open ? <ConflictDiff conflict={open} picks={props.picks} busy={props.busy.has(open.id)} onPick={props.onPick} onResolve={props.onResolve} onClose={() => props.onOpenConflict(undefined)} /> : null}
    </main>
  );
}

/** A one-line summary of an import. */
export function importSummary(imported: ConnectorImport): string {
  const name = connectorName(imported.connector);
  if (imported.skipped.length === 0) return t("Imported {0}: {1} files copied, {2} already there. The connector is off now.", name, imported.copied.length, imported.unchanged.length);
  return t("Imported {0}: {1} files copied, {2} already there, {3} not copied (listed below). The connector is off now.", name, imported.copied.length, imported.unchanged.length, imported.skipped.length);
}
