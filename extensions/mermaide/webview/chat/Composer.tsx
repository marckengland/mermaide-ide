// The composer (R2.6, R2.9, R2.10): the message box with `#` references and image attachments,
// the queue-or-steer choice while a turn runs, and the agent, model, and effort pickers.
// Typing `#` (or the "Add context" button) opens the reference list; File, Folder, and Spec
// then ask the host which one. Enter sends, Shift+Enter starts a new line, and Ctrl+Enter
// (Cmd+Enter on macOS) sends the other way while a turn runs.
import { ImageMediaType, MAX_IMAGE_BASE64_CHARS, MAX_IMAGES, MAX_REFERENCES, type ChatReferenceChip, type ChatSelection, type CommandDefinition, type ImagePart, type ReasoningEffort, type ReferenceKind } from "@mermaide/protocol";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import { Option, Select } from "../shared/controls.tsx";
import { valueOf } from "../shared/events.ts";
import { formatBytes } from "../shared/format.ts";
import { t } from "../shared/l10n.ts";
import { commandChoices, commandTrigger, completeCommand } from "./commands.ts";

export type SendMode = "queue" | "steer" | "auto";

/** How a send went: failed (with the reason), or sent (with a note, such as a steer that became the next turn). */
export type SendReport = { readonly kind: "failed"; readonly message: string } | { readonly kind: "sent"; readonly note?: string };

export interface Draft {
  readonly text: string;
  readonly references: readonly ChatReferenceChip[];
  readonly images: readonly ImagePart[];
  readonly mode: SendMode;
}

/** The pickers' choices: models whose provider has a credential, and the agents. */
export interface PickerOptions {
  readonly models: readonly { readonly id: string; readonly label: string; readonly efforts: readonly ReasoningEffort[] }[];
  readonly agents: readonly { readonly name: string; readonly description: string }[];
}

export interface ComposerProps {
  /** A turn is running in this session, so a message can steer it or wait as the next turn. */
  readonly running: boolean;
  /** The Core isn't healthy: nothing can be sent. */
  readonly disabled: boolean;
  readonly selection: ChatSelection;
  readonly options: PickerOptions | undefined;
  readonly commands?: readonly CommandDefinition[] | undefined;
  readonly commandsLoading?: boolean | undefined;
  readonly commandsError?: string | undefined;
  /** Send the draft. Resolves to what to tell the user: an error (the draft stays), or a note once it's sent. */
  readonly onSend: (draft: Draft) => Promise<SendReport>;
  readonly onPick: (kind: ReferenceKind) => Promise<ChatReferenceChip | null>;
  readonly onSelect: (patch: Partial<ChatSelection>) => void;
  /** References sent from the editor (R35.1): added to the draft, then `onIncomingTaken` clears them. */
  readonly incoming?: readonly ChatReferenceChip[] | undefined;
  readonly onIncomingTaken?: (() => void) | undefined;
}

/** The same reference: the same kind and source, and the same lines when it's a range. */
export const sameReference = (a: ChatReferenceChip, b: ChatReferenceChip): boolean => a.kind === b.kind && a.source === b.source && a.range?.startLine === b.range?.startLine && a.range?.endLine === b.range?.endLine;

interface ReferenceChoice {
  readonly kind: ReferenceKind;
  readonly keyword: string;
  readonly label: () => string;
  readonly hint: () => string;
}

export const REFERENCE_CHOICES: readonly ReferenceChoice[] = [
  { kind: "file", keyword: "file", label: () => t("#File"), hint: () => t("A file's content") },
  { kind: "folder", keyword: "folder", label: () => t("#Folder"), hint: () => t("A folder's tree") },
  { kind: "problems", keyword: "problems", label: () => t("#Problems"), hint: () => t("Errors and warnings in the workspace") },
  { kind: "terminal", keyword: "terminal", label: () => t("#Terminal"), hint: () => t("Recent output of the active terminal") },
  { kind: "git-diff", keyword: "gitdiff", label: () => t("#Git Diff"), hint: () => t("Uncommitted changes") },
  { kind: "spec", keyword: "spec", label: () => t("#Spec"), hint: () => t("A spec's requirements, design, and tasks") },
];

export const EFFORT_ORDER: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

export function effortLabel(effort: ReasoningEffort): string {
  switch (effort) {
    case "low":
      return t("Low");
    case "medium":
      return t("Medium");
    case "high":
      return t("High");
    case "xhigh":
      return t("Extra high");
    case "max":
      return t("Max");
    default: {
      const _exhaustive: never = effort;
      return _exhaustive;
    }
  }
}

/** The `#word` being typed just before the caret, if any. */
export function referenceTrigger(text: string, caret: number): { readonly start: number; readonly query: string } | undefined {
  const before = text.slice(0, caret);
  const match = /(^|\s)#([A-Za-z-]*)$/.exec(before);
  const word = match?.[2];
  if (word === undefined) return undefined;
  return { start: caret - word.length - 1, query: word.toLowerCase().replace(/-/g, "") };
}

const IMAGE_TYPES = ImageMediaType.options;
const isImageType = (type: string): type is ImagePart["mediaType"] => IMAGE_TYPES.some((candidate) => candidate === type);

/** Read an image file as an attachment, or say why it can't be one. */
async function readImage(file: File): Promise<{ readonly image: ImagePart } | { readonly error: string }> {
  const mediaType = file.type;
  if (!isImageType(mediaType)) return { error: t("{0} isn't a PNG, JPEG, GIF, or WebP image.", file.name) };
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result.slice(reader.result.indexOf(",") + 1) : "");
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsDataURL(file);
  });
  if (data.length > MAX_IMAGE_BASE64_CHARS) return { error: t("{0} is {1}; images can be up to 2 MB.", file.name, formatBytes(file.size)) };
  return { image: { type: "image", name: file.name.slice(0, 200) || "image", mediaType, data } };
}

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

export function Composer(props: ComposerProps) {
  const { running, disabled, selection, options } = props;
  const [text, setText] = useState("");
  const editRevision = useRef(0);
  const [references, setReferences] = useState<readonly ChatReferenceChip[]>([]);
  const [images, setImages] = useState<readonly ImagePart[]>([]);
  const [mode, setMode] = useState<SendMode>("queue");
  const [error, setError] = useState<string>();
  const [note, setNote] = useState<string>();
  const [sending, setSending] = useState(false);
  const [menu, setMenu] = useState<{ readonly from: "typing" | "button"; readonly start: number; readonly query: string; readonly active: number }>();
  const [commandMenu, setCommandMenu] = useState<{ readonly start: number; readonly query: string; readonly active: number }>();
  const box = useRef<HTMLTextAreaElement>(null);
  const commandCaret = useRef<number | null>(null);
  const files = useRef<HTMLInputElement>(null);
  const id = useId();
  const listId = `${id}-references`;
  const hintId = `${id}-hint`;
  const commandListId = `${id}-commands`;
  const commandOptions = commandMenu ? commandChoices(props.commands ?? [], commandMenu.query) : [];
  const other: SendMode = mode === "queue" ? "steer" : "queue";
  const choices = menu ? REFERENCE_CHOICES.filter((choice) => choice.keyword.startsWith(menu.query)) : [];
  useEffect(() => { if (commandMenu) document.getElementById(`${commandListId}-${commandOptions[commandMenu.active]?.name}`)?.scrollIntoView({ block: "nearest" }); }, [commandMenu?.active, commandMenu?.query, commandListId]);

  // Restore completion selection after the value commits, before a new input can select text.
  useLayoutEffect(() => {
    const position = commandCaret.current;
    if (position === null) return;
    commandCaret.current = null;
    box.current?.focus();
    box.current?.setSelectionRange(position, position);
  }, [text, commandMenu]);

  const send = async (how: SendMode) => {
    const body = text.trim();
    if (!body || sending || disabled) return;
    const effective = running ? how : "queue";
    if (effective === "steer" && (references.length > 0 || images.length > 0)) {
      setError(t("A steering message is text only. Remove the references and images, or queue it."));
      return;
    }
    const submittedRevision = editRevision.current;
    setSending(true);
    setError(undefined);
    setNote(undefined);
    const report = await props.onSend({ text: body, references, images, mode: effective });
    setSending(false);
    if (report.kind === "failed") {
      setError(report.message);
      return;
    }
    setNote(report.note);
    // The editor stays live while the host resolves references and queues the turn.
    if (submittedRevision === editRevision.current) setText(current => current === text ? "" : current);
    setCommandMenu(current => current === commandMenu ? undefined : current);
    setReferences(current => current.filter(chip => !references.includes(chip)));
    setImages(current => current.filter(image => !images.includes(image)));
  };

  const { incoming, onIncomingTaken } = props;
  useEffect(() => {
    if (!incoming || incoming.length === 0) return;
    onIncomingTaken?.();
    setReferences((list) => {
      const added = incoming.filter((chip) => !list.some((existing) => sameReference(existing, chip)));
      if (list.length + added.length > MAX_REFERENCES) setError(t("A message can have up to {0} references.", MAX_REFERENCES));
      return [...list, ...added].slice(0, MAX_REFERENCES);
    });
    box.current?.focus();
  }, [incoming, onIncomingTaken]);

  const choose = async (kind: ReferenceKind) => {
    const current = menu;
    setMenu(undefined);
    if (current?.from === "typing") {
      // Take out the `#word` that opened the list.
      const caret = box.current?.selectionStart ?? text.length;
      setText((value) => value.slice(0, current.start) + value.slice(Math.max(caret, current.start + 1 + current.query.length)));
    }
    box.current?.focus();
    if (references.length >= MAX_REFERENCES) {
      setError(t("A message can have up to {0} references.", MAX_REFERENCES));
      return;
    }
    const chip = await props.onPick(kind);
    if (!chip) return;
    setReferences((list) => (list.some((existing) => sameReference(existing, chip)) ? list : [...list, chip]));
  };

  const addImages = async (list: readonly File[]) => {
    const problems: string[] = [];
    const added: ImagePart[] = [];
    for (const file of list) {
      if (images.length + added.length >= MAX_IMAGES) {
        problems.push(t("A message can have up to {0} images.", MAX_IMAGES));
        break;
      }
      let read: Awaited<ReturnType<typeof readImage>>;
      try {
        read = await readImage(file);
      } catch {
        read = { error: t("{0} couldn't be read.", file.name) };
      }
      if ("error" in read) problems.push(read.error);
      else added.push(read.image);
    }
    if (added.length > 0) setImages((current) => [...current, ...added]);
    setError(problems.length > 0 ? problems.join(" ") : undefined);
  };

  const chooseCommand = (command: CommandDefinition) => {
    if (!commandMenu) return;
    const caret = box.current?.selectionStart ?? text.length;
    setText(completeCommand(text, commandMenu, caret, command.name));
    commandCaret.current = commandMenu.start + command.name.length + 2;
    setCommandMenu(undefined);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (commandMenu) {
      if ((event.key === "ArrowDown" || event.key === "ArrowUp") && commandOptions.length) {
        event.preventDefault(); const step = event.key === "ArrowDown" ? 1 : -1;
        setCommandMenu({ ...commandMenu, active: (commandMenu.active + step + commandOptions.length) % commandOptions.length }); return;
      }
      if ((event.key === "Enter" || event.key === "Tab" || event.key === " " && event.currentTarget.tagName === "UL") && commandOptions.length) {
        event.preventDefault(); const command = commandOptions[commandMenu.active] ?? commandOptions[0]; if (command) chooseCommand(command); return;
      }
      if (event.key === "Escape") { event.preventDefault(); setCommandMenu(undefined); box.current?.focus(); return; }
    }
    if (menu && choices.length > 0) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setMenu({ ...menu, active: (menu.active + step + choices.length) % choices.length });
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const choice = choices[menu.active] ?? choices[0];
        if (choice) void choose(choice.kind);
        return;
      }
    }
    if (menu && event.key === "Escape") {
      event.preventDefault();
      setMenu(undefined);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send(event.ctrlKey || event.metaKey ? other : mode);
    }
  };

  const onInput = (value: string, caret: number) => {
    editRevision.current++;
    setText(value);
    const command = commandTrigger(value, caret);
    setCommandMenu(command ? { ...command, active: 0 } : undefined);
    const trigger = referenceTrigger(value, caret);
    setMenu(trigger ? { from: "typing", start: trigger.start, query: trigger.query, active: 0 } : undefined);
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = [...event.clipboardData.files].filter((file) => file.type.startsWith("image/"));
    if (pasted.length === 0) return;
    event.preventDefault();
    void addImages(pasted);
  };

  const onDrop = (event: DragEvent<HTMLElement>) => {
    const dropped = [...event.dataTransfer.files].filter((file) => file.type.startsWith("image/"));
    if (dropped.length === 0) return;
    event.preventDefault();
    void addImages(dropped);
  };

  const model = options?.models.find((candidate) => candidate.id === selection.model);
  // With the default role's chain, any effort a usable model supports can be asked for.
  const efforts = selection.model === null ? EFFORT_ORDER.filter((effort) => options?.models.some((candidate) => candidate.efforts.includes(effort))) : (model?.efforts ?? []);
  const activeOption = menu && choices[menu.active] ? `${listId}-${choices[menu.active]?.kind}` : undefined;
  const sendLabel = !running ? t("Send") : mode === "steer" ? t("Steer") : mode === "auto" ? t("Auto") : t("Queue");

  return (
    <form
      className="composer"
      aria-label={t("Message composer")}
      onSubmit={(event) => {
        event.preventDefault();
        void send(mode);
      }}
      onDragOver={(event) => {
        if ([...event.dataTransfer.items].some((item) => item.type.startsWith("image/"))) event.preventDefault();
      }}
      onDrop={onDrop}
    >
      {references.length + images.length > 0 ? (
        <ul className="composer-chips" aria-label={t("Attached to this message")}>
          {references.map((chip) => (
            <li key={`${chip.kind}:${chip.source}`} className="chip">
              <span title={chip.source}>{chip.label}</span>
              <button type="button" className="chip-remove" aria-label={t("Remove {0}", chip.label)} onClick={() => setReferences((list) => list.filter((candidate) => candidate !== chip))}>
                ×
              </button>
            </li>
          ))}
          {images.map((image, index) => (
            <li key={`image-${index}`} className="chip image-chip">
              <img src={`data:${image.mediaType};base64,${image.data}`} alt="" />
              <span>{image.name}</span>
              <button type="button" className="chip-remove" aria-label={t("Remove image {0}", image.name)} onClick={() => setImages((list) => list.filter((candidate) => candidate !== image))}>
                ×
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="composer-box">
        <label htmlFor={`${id}-text`} className="visually-hidden">
          {t("Message")}
        </label>
        <textarea
          id={`${id}-text`}
          ref={box}
          className="composer-input"
          rows={3}
          value={text}
          disabled={disabled}
          placeholder={running ? t("Steer the running turn, or queue a message for the next one") : t("Ask Mermaide. Type # to add context")}
          aria-describedby={hintId}
          aria-controls={commandMenu ? commandListId : menu ? listId : undefined}
          aria-activedescendant={commandMenu && commandOptions[commandMenu.active] ? `${commandListId}-${commandOptions[commandMenu.active]?.name}` : menu?.from === "typing" ? activeOption : undefined}
          onChange={(event) => onInput(event.target.value, event.target.selectionStart)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onBlur={(event) => {
            if (event.relatedTarget instanceof Node && document.getElementById(commandListId)?.contains(event.relatedTarget)) return;
            if (menu?.from === "typing") setMenu(undefined);
            setCommandMenu(undefined);
          }}
        />
        {commandMenu ? (
          <div className="command-menu">
            {commandOptions.length ? <ul id={commandListId} role="listbox" tabIndex={0} onKeyDown={onKeyDown} onBlur={(event) => { if (event.relatedTarget === box.current || event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return; setCommandMenu(undefined); }} aria-activedescendant={commandOptions[commandMenu.active] ? `${commandListId}-${commandOptions[commandMenu.active]?.name}` : undefined} className="reference-menu" aria-label={t("Commands")}>
              {commandOptions.map((command, index) => <li key={command.name} id={`${commandListId}-${command.name}`} role="option" aria-selected={index === commandMenu.active} className={index === commandMenu.active ? "active" : undefined} onMouseDown={(event) => event.preventDefault()} onClick={() => chooseCommand(command)}>
                <span className="reference-name">/{command.name}</span> <span className="command-source">{command.source === "builtin" ? t("Built-in") : command.source}</span>
                <span className="hint">{command.description}</span>
              </li>)}
            </ul> : <p role="status" className="hint">{props.commandsLoading ? t("Loading commands…") : props.commandsError ?? t("No commands match.")}</p>}
          </div>
        ) : null}
        {menu && choices.length > 0 ? (
          <ul
            id={listId}
            role="listbox"
            className="reference-menu"
            aria-label={t("Add context")}
            tabIndex={menu.from === "button" ? 0 : -1}
            aria-activedescendant={menu.from === "button" ? activeOption : undefined}
            ref={(node) => {
              if (node && menu.from === "button" && document.activeElement !== node) node.focus();
            }}
            onKeyDown={(event) => {
              if (menu.from !== "button") return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const step = event.key === "ArrowDown" ? 1 : -1;
                setMenu({ ...menu, active: (menu.active + step + choices.length) % choices.length });
              } else if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                const choice = choices[menu.active];
                if (choice) void choose(choice.kind);
              } else if (event.key === "Escape" || event.key === "Tab") {
                if (event.key === "Escape") event.preventDefault();
                setMenu(undefined);
                box.current?.focus();
              }
            }}
          >
            {choices.map((choice, index) => (
              <li
                key={choice.kind}
                id={`${listId}-${choice.kind}`}
                role="option"
                aria-selected={index === menu.active}
                className={index === menu.active ? "active" : undefined}
                // Keep focus in the text box when clicking a choice.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void choose(choice.kind)}
              >
                <span className="reference-name">{choice.label()}</span> <span className="hint">{choice.hint()}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <p id={hintId} className="hint composer-hint">
        {running
          ? mode === "auto"
            ? t("Enter chooses Auto. {0}+Enter queues it instead.", isMac ? "Cmd" : "Ctrl")
            : mode === "queue"
            ? t("Enter queues it for the next turn. {0}+Enter steers the running turn instead.", isMac ? "Cmd" : "Ctrl")
            : t("Enter steers the running turn at its next tool call. {0}+Enter queues it instead.", isMac ? "Cmd" : "Ctrl")
          : t("Enter sends, Shift+Enter adds a line.")}
      </p>
      {error ? (
        <p className="notice composer-error" role="alert">
          {error}
        </p>
      ) : null}
      <p className="hint composer-note" role="status">
        {note ?? ""}
      </p>
      <div className="composer-bar">
        <button type="button" className="tool-button" aria-haspopup="listbox" aria-expanded={menu?.from === "button"} disabled={disabled} onClick={() => setMenu(menu?.from === "button" ? undefined : { from: "button", start: 0, query: "", active: 0 })}>
          {t("Add context")}
        </button>
        <button type="button" className="tool-button" disabled={disabled || images.length >= MAX_IMAGES} onClick={() => files.current?.click()}>
          {t("Attach image")}
        </button>
        <input
          ref={files}
          type="file"
          hidden
          accept={IMAGE_TYPES.join(",")}
          multiple
          onChange={(event) => {
            const picked = [...(event.target.files ?? [])];
            event.target.value = "";
            void addImages(picked);
          }}
        />
        <span className="composer-pickers">
          <label className="picker">
            <span className="visually-hidden">{t("Agent")}</span>
            <Select
              label={t("Agent")}
              value={selection.agent}
              onChange={(event) => {
                const agent = valueOf(event);
                if (agent && agent !== selection.agent) props.onSelect({ agent });
              }}
            >
              {(options?.agents ?? [{ name: selection.agent, description: "" }]).map((agent) => (
                <Option key={agent.name} value={agent.name}>
                  {agent.name}
                </Option>
              ))}
            </Select>
          </label>
          <label className="picker">
            <span className="visually-hidden">{t("Model")}</span>
            <Select
              label={t("Model")}
              value={selection.model ?? ""}
              onChange={(event) => {
                const picked = valueOf(event);
                const next = picked === "" ? null : picked;
                if (next !== selection.model) props.onSelect({ model: next });
              }}
            >
              <Option value="">{t("Default role")}</Option>
              {selection.model !== null && !model ? <Option value={selection.model}>{selection.model}</Option> : null}
              {(options?.models ?? []).map((candidate) => (
                <Option key={candidate.id} value={candidate.id}>
                  {candidate.label}
                </Option>
              ))}
            </Select>
          </label>
          {efforts.length > 0 ? (
            <label className="picker">
              <span className="visually-hidden">{t("Reasoning effort")}</span>
              <Select
                label={t("Reasoning effort")}
                value={selection.effort ?? ""}
                onChange={(event) => {
                  const picked = valueOf(event);
                  const next = EFFORT_ORDER.find((effort) => effort === picked) ?? null;
                  if (next !== selection.effort) props.onSelect({ effort: next });
                }}
              >
                <Option value="">{t("Default effort")}</Option>
                {efforts.map((effort) => (
                  <Option key={effort} value={effort}>
                    {effortLabel(effort)}
                  </Option>
                ))}
              </Select>
            </label>
          ) : null}
        </span>
        {running ? (
          <span role="group" aria-label={t("While a turn runs")} className="mode-toggle">
            {(["queue", "steer", "auto"] as const).map((option) => (
              <button key={option} type="button" aria-pressed={mode === option} className={mode === option ? "active" : undefined} disabled={sending} onClick={() => setMode(option)}>
                {option === "queue" ? t("Queue") : option === "auto" ? t("Auto") : t("Steer")}
              </button>
            ))}
          </span>
        ) : null}
        <button type="submit" className="send-button" disabled={disabled || sending || text.trim() === ""}>
          {sendLabel}
        </button>
      </div>
    </form>
  );
}
