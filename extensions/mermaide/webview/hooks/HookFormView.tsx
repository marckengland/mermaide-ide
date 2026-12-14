// The guided hook form (R5.7; design: "a guided form in Agent settings"): trigger, matcher (with
// tool-name suggestions from the connector alias table for tool triggers, and path examples for
// file triggers), action type (a command or an agent prompt), the command's timeout, and where the
// hook goes (workspace or user). It validates as you type against the hooks schema; the Core
// checks again before writing. Presentational: state comes in as props.
import type { ConfigScope, HookList, HookView } from "@mermaide/protocol";
import { Button, ProgressRing } from "../shared/controls.tsx";
import { t } from "../shared/l10n.ts";
import type { FieldIssue } from "./validate.ts";

export interface HookFormState {
  /** The hook being edited, or null for a new one. */
  readonly editing: string | null;
  readonly name: string;
  readonly description: string;
  readonly trigger: string;
  readonly matcher: string;
  readonly actionType: "command" | "agent";
  readonly command: string;
  readonly prompt: string;
  /** As typed; empty means the default (60 s). */
  readonly timeout: string;
  readonly scope: ConfigScope;
  /** File name in `.mermaide/hooks/`, without `.json`; empty means one made from the name. */
  readonly file: string;
}

export const EMPTY_FORM: HookFormState = { editing: null, name: "", description: "", trigger: "PostFileSave", matcher: "", actionType: "command", command: "", prompt: "", timeout: "", scope: "workspace", file: "" };

const TOOL_TRIGGERS = new Set(["PreToolUse", "PostToolUse"]);
const FILE_TRIGGERS = new Set(["PostFileCreate", "PostFileSave", "PostFileDelete"]);
const FILE_EXAMPLES = ["\\.(ts|tsx)$", "\\.py$", "^src/", "\\.md$"];

/** The entry the form describes, as it would be written (empty optional fields left out). */
export function entryFrom(state: HookFormState): Record<string, unknown> {
  const timeout = state.timeout.trim();
  const action =
    state.actionType === "command"
      ? { type: "command", command: state.command, ...(timeout === "" ? {} : { timeout: /^-?\d+$/.test(timeout) ? Number(timeout) : timeout }) }
      : { type: "agent", prompt: state.prompt };
  return {
    name: state.name.trim(),
    ...(state.description.trim() ? { description: state.description.trim() } : {}),
    trigger: state.trigger,
    ...(state.matcher ? { matcher: state.matcher } : {}),
    action,
  };
}

/** The form's fields for an existing hook. */
export function formFrom(hook: HookView): HookFormState {
  return {
    editing: hook.id,
    name: hook.name,
    description: hook.description ?? "",
    trigger: hook.trigger,
    matcher: hook.matcher ?? "",
    actionType: hook.action.type,
    command: hook.action.type === "command" ? hook.action.command : "",
    prompt: hook.action.type === "agent" ? hook.action.prompt : "",
    timeout: hook.action.type === "command" && hook.action.timeout !== undefined ? String(hook.action.timeout) : "",
    scope: hook.scope,
    file: "",
  };
}

/** The form field an issue belongs to (its element id), from the issue's JSON pointer. */
export function fieldOf(issue: FieldIssue): string {
  const key = issue.path.split("/").filter(Boolean).at(-1) ?? "";
  switch (key) {
    case "name":
    case "description":
    case "trigger":
    case "matcher":
    case "command":
    case "prompt":
    case "timeout":
      return `hook-${key}`;
    default:
      return "hook-form";
  }
}

export interface HookFormViewProps {
  readonly list: HookList | undefined;
  readonly state: HookFormState;
  readonly issues: readonly FieldIssue[];
  /** Whether the user has tried to save (issues then show for untouched fields too). */
  readonly touched: ReadonlySet<string>;
  readonly busy: boolean;
  readonly error: string | undefined;
  readonly status: string | undefined;
  readonly triggers: readonly string[];
  readonly onChange: (patch: Partial<HookFormState>) => void;
  readonly onTouch: (field: string) => void;
  readonly onEdit: (id: string | null) => void;
  readonly onSave: () => void;
}

function FieldError({ id, issues, shown }: { readonly id: string; readonly issues: readonly FieldIssue[]; readonly shown: boolean }) {
  const mine = issues.filter((issue) => fieldOf(issue) === id);
  if (!shown || mine.length === 0) return null;
  return (
    <p className="field-error" id={`${id}-error`}>
      {mine.map((issue) => issue.message).join("; ")}
    </p>
  );
}

export function HookFormView(props: HookFormViewProps) {
  const { state, issues, list, touched } = props;
  const shown = (id: string) => touched.has(id) || touched.has("*");
  const invalid = (id: string) => shown(id) && issues.some((issue) => fieldOf(issue) === id);
  const described = (id: string, hint?: string) => [invalid(id) ? `${id}-error` : undefined, hint].filter(Boolean).join(" ") || undefined;
  const editable = (list?.hooks ?? []).filter((hook) => hook.readOnly === null);
  const toolSuggestions = (list?.tools ?? []).flatMap((tool) => [tool.name, ...tool.aliases]);
  const suggestions = TOOL_TRIGGERS.has(state.trigger) ? ["^(write|edit)$", "^shell$", ...toolSuggestions] : FILE_TRIGGERS.has(state.trigger) ? FILE_EXAMPLES : [];
  const matcherHint = TOOL_TRIGGERS.has(state.trigger)
    ? t("A regular expression tested against the tool name. Kiro's names (fs_write, executeBash) match Mermaide's tools too.")
    : FILE_TRIGGERS.has(state.trigger)
      ? t("A regular expression tested against the file path, relative to the workspace.")
      : t("This trigger has nothing to match. Leave it empty to run on every event.");
  const text = (id: string, label: string, value: string, patch: (value: string) => Partial<HookFormState>, extra: { readonly hint?: string; readonly list?: string; readonly required?: boolean; readonly inputMode?: "numeric"; readonly disabled?: boolean } = {}) => (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="text"
        value={value}
        spellCheck={false}
        disabled={extra.disabled}
        list={extra.list}
        inputMode={extra.inputMode}
        aria-required={extra.required ? true : undefined}
        aria-invalid={invalid(id) ? true : undefined}
        aria-describedby={described(id, extra.hint ? `${id}-hint` : undefined)}
        onChange={(event) => props.onChange(patch(event.currentTarget.value))}
        onBlur={() => props.onTouch(id)}
      />
      {extra.hint ? (
        <p className="hint" id={`${id}-hint`}>
          {extra.hint}
        </p>
      ) : null}
      <FieldError id={id} issues={issues} shown={shown(id)} />
    </div>
  );
  return (
    <main>
      <h1>{t("Hooks")}</h1>
      <p className="hint">{t("A hook runs a command or adds a prompt for the agent when something happens: a tool call, a file save, the end of a turn. It's saved as a .mermaide/hooks/*.json file, the same format as Kiro's.")}</p>
      <div aria-live="polite">
        {props.error ? (
          <div className="error" role="alert">
            {props.error}
          </div>
        ) : null}
        {props.status ? <p className="hint">{props.status}</p> : null}
      </div>
      {list === undefined ? <ProgressRing aria-label={t("Loading")} /> : null}
      <form
        id="hook-form"
        aria-label={state.editing ? t("Edit the hook") : t("New hook")}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          props.onSave();
        }}
      >
        <div className="field">
          <label htmlFor="hook-edit">{t("Hook")}</label>
          <select id="hook-edit" value={state.editing ?? ""} onChange={(event) => props.onEdit(event.currentTarget.value || null)}>
            <option value="">{t("New hook")}</option>
            {editable.map((hook) => (
              <option key={hook.id} value={hook.id}>
                {t("Edit {0} ({1})", hook.name, hook.scope === "workspace" ? t("Workspace") : t("User"))}
              </option>
            ))}
          </select>
        </div>
        {text("hook-name", t("Name"), state.name, (name) => ({ name }), { required: true })}
        {text("hook-description", t("Description (optional)"), state.description, (description) => ({ description }))}
        <div className="field">
          <label htmlFor="hook-trigger">{t("When")}</label>
          <select id="hook-trigger" value={state.trigger} aria-invalid={invalid("hook-trigger") ? true : undefined} aria-describedby={described("hook-trigger")} onChange={(event) => props.onChange({ trigger: event.currentTarget.value })}>
            {props.triggers.map((trigger) => (
              <option key={trigger} value={trigger}>
                {trigger}
              </option>
            ))}
          </select>
          <FieldError id="hook-trigger" issues={issues} shown={shown("hook-trigger")} />
        </div>
        {text("hook-matcher", t("Matcher (optional)"), state.matcher, (matcher) => ({ matcher }), { hint: matcherHint, ...(suggestions.length > 0 ? { list: "hook-matcher-suggestions" } : {}) })}
        {suggestions.length > 0 ? (
          <datalist id="hook-matcher-suggestions">
            {[...new Set(suggestions)].map((suggestion) => (
              <option key={suggestion} value={suggestion} />
            ))}
          </datalist>
        ) : null}
        <fieldset className="field">
          <legend>{t("Action")}</legend>
          <label className="choice">
            <input type="radio" name="hook-action" value="command" checked={state.actionType === "command"} onChange={() => props.onChange({ actionType: "command" })} /> {t("Run a command")}
          </label>
          <label className="choice">
            <input type="radio" name="hook-action" value="agent" checked={state.actionType === "agent"} onChange={() => props.onChange({ actionType: "agent" })} /> {t("Add a prompt for the agent")}
          </label>
        </fieldset>
        {state.actionType === "command" ? (
          <>
            {text("hook-command", t("Command"), state.command, (command) => ({ command }), { required: true, hint: t("A shell command, run in the workspace (sandboxed) with the event as JSON on stdin. Exit 2 blocks the action (PreToolUse, UserPromptSubmit, PreTaskExec) or keeps the turn going (Stop).") })}
            {text("hook-timeout", t("Timeout in seconds (optional)"), state.timeout, (timeout) => ({ timeout }), { inputMode: "numeric", hint: t("1 to 3600. The default is 60.") })}
          </>
        ) : (
          <div className="field">
            <label htmlFor="hook-prompt">{t("Prompt")}</label>
            <textarea
              id="hook-prompt"
              rows={4}
              value={state.prompt}
              aria-required
              aria-invalid={invalid("hook-prompt") ? true : undefined}
              aria-describedby={described("hook-prompt", "hook-prompt-hint")}
              onChange={(event) => props.onChange({ prompt: event.currentTarget.value })}
              onBlur={() => props.onTouch("hook-prompt")}
            />
            <p className="hint" id="hook-prompt-hint">
              {t("Added as a reminder to the agent's next model call.")}
            </p>
            <FieldError id="hook-prompt" issues={issues} shown={shown("hook-prompt")} />
          </div>
        )}
        <fieldset className="field" disabled={state.editing !== null}>
          <legend>{t("Save in")}</legend>
          <label className="choice">
            <input type="radio" name="hook-scope" value="workspace" checked={state.scope === "workspace"} onChange={() => props.onChange({ scope: "workspace" })} /> {t("This workspace ({0})", ".mermaide/hooks")}
          </label>
          <label className="choice">
            <input type="radio" name="hook-scope" value="user" checked={state.scope === "user"} onChange={() => props.onChange({ scope: "user" })} /> {t("All my workspaces ({0})", "~/.mermaide/hooks")}
          </label>
        </fieldset>
        {state.editing === null ? text("hook-file", t("File name (optional)"), state.file, (file) => ({ file }), { hint: t("Without .json. Empty means a name made from the hook's name; an existing file gets the hook added.") }) : null}
        <FieldError id="hook-form" issues={issues} shown={shown("*")} />
        <div className="row-actions start">
          <Button onClick={props.onSave} disabled={props.busy}>
            {state.editing ? t("Save changes") : t("Create hook")}
          </Button>
          {props.busy ? <ProgressRing aria-label={t("Saving")} /> : null}
        </div>
        <details>
          <summary>{t("The hook as JSON")}</summary>
          <pre className="entry-json" tabIndex={0} aria-label={t("The hook as JSON")}>
            {JSON.stringify(entryFrom(state), null, 2)}
          </pre>
        </details>
      </form>
    </main>
  );
}
