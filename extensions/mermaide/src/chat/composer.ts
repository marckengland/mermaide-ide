// What the chat composer and session header ask the host to do (R2.6, R2.9, R2.10, R2.11): send
// a message (queued as the next turn, or steering the running one), pick and resolve `#`
// references, start a session, rename, pin, pick the agent, model, and effort, and export. The
// VS Code parts (dialogs, workspace reads) come in through `ComposerPorts`, so this runs in
// tests against a real Core.
import { randomUUID } from "node:crypto";
import { AutoSendResult, TurnId, Attention, CommandResult, ProjectSetup, Session, SessionExport, Steer, Turn, type ChatReferenceChip, type ChatRequest, type ChatSelection, type ReferenceKind, type ReferencePart, type SessionId } from "@mermaide/protocol";
import type { CallResult, ChatStore, CoreCall } from "./store.ts";

export type ComposerRequest = Extract<ChatRequest, { type: "chat.send" | "chat.pickReference" | "chat.newSession" | "chat.updateSession" | "chat.export" | "chat.openInCli" | "chat.answerAttention" | "chat.revert" | "chat.unrevert" }>;

export interface ComposerPorts {
  readonly call: CoreCall;
  readonly extensionCommand?: (id:string,args:string,sessionId:string|null)=>Promise<string|undefined>;
  /** Read what each chip points at (a file, the problems list, the terminal…) into a reference part. */
  readonly resolve: (chips: readonly ChatReferenceChip[]) => Promise<ReferencePart[]>;
  /** Let the user pick what a `#File`, `#Folder`, or `#Spec` points at; null when cancelled. */
  readonly pick: (kind: ReferenceKind) => Promise<ChatReferenceChip | null>;
  /** Ask which format to export in; undefined when cancelled. */
  readonly chooseExportFormat: () => Promise<"markdown" | "json" | undefined>;
  /** Save an export where the user picks; the path, or null when cancelled. */
  readonly save: (exported: SessionExport) => Promise<string | null>;
  /** Remember the last choice for new sessions (VS Code global state). */
  readonly openInCli?: ((sessionId: SessionId) => Promise<CallResult>) | undefined;
  readonly rememberDefaults: (defaults: ChatSelection) => void;
  /** Translate a UI string (vscode.l10n.t); English with `{0}` placeholders filled in by default. */
  readonly t?: (message: string, ...args: (string | number)[]) => string;
}

const english = (message: string, ...args: (string | number)[]): string => message.replace(/\{(\d+)\}/g, (match, index: string) => String(args[Number(index)] ?? match));

/** What `chat.send` reports back: the turn it queued, or the steering message it sent. */
export type SendOutcome = { readonly kind: "queued"; readonly turnId: string; readonly sessionId: SessionId; readonly fellBack: boolean } | { readonly kind: "steered"; readonly steerId: string; readonly sessionId: SessionId };

const failure = (status: number, code: string, message: string): CallResult => ({ ok: false, error: { status, code, message } });

/** Whether the message is the `/init` command: `/init` alone, or followed by whitespace and anything (ignored for now). */
export const isInitCommand = (text: string): boolean => /^\/init(?:\s|$)/.test(text.trim());

export class ChatComposer {
  readonly #store: ChatStore;
  readonly #ports: ComposerPorts;
  readonly #t: (message: string, ...args: (string | number)[]) => string;
  readonly #commandNamespace = randomUUID();
  readonly #commands = new Map<string, { signature: string; result: Promise<CallResult> }>();

  constructor(store: ChatStore, ports: ComposerPorts) {
    this.#store = store;
    this.#ports = ports;
    this.#t = ports.t ?? english;
  }

  /** Handle one request. Returns the result to post back, or undefined for requests without one. */
  async handle(message: ComposerRequest, bindDraft?: (id: SessionId) => void): Promise<CallResult | undefined> {
    switch (message.type) {
      case "chat.send":
        return this.#send(message, bindDraft);
      case "chat.pickReference":
        return { ok: true, value: await this.#ports.pick(message.kind) };
      case "chat.newSession":
        this.#store.startNew();
        return undefined;
      case "chat.updateSession":
        return this.#update(message.sessionId, message.patch);
      case "chat.export":
        return this.#export(message.sessionId);
      case "chat.openInCli":
        if (!this.#store.state.sessions.some((session) => session.id === message.sessionId)) return failure(404, "not_found", this.#t("This session is not available in the workspace."));
        return this.#ports.openInCli?.(message.sessionId) ?? failure(503, "unavailable", this.#t("Open in CLI is not available."));
      case "chat.answerAttention":
        return this.#answer(message.attentionId, message.answer);
      case "chat.revert":
        return this.#rewind(message.sessionId, this.#ports.call("revertSession", { params: { id: message.sessionId }, body: { turnId: message.turnId } }));
      case "chat.unrevert":
        return this.#rewind(message.sessionId, this.#ports.call("unrevertSession", { params: { id: message.sessionId } }));
      default: {
        const _exhaustive: never = message;
        return _exhaustive;
      }
    }
  }

  /**
   * Set up the project (`/init`, R4.6): the Core starts a Supervised project-setup session whose
   * drafts land in change review. The chat switches to it, so the Changes view shows the drafts.
   */
  async setUpProject(): Promise<CallResult> {
    const { defaults } = this.#store.state;
    const started = await this.#ports.call("startProjectSetup", { body: { model: defaults.model, effort: defaults.effort } });
    if (!started.ok) return started;
    const setup = ProjectSetup.safeParse(started.value);
    if (!setup.success) return failure(0, "invalid_response", setup.error.message);
    await this.#store.select(setup.data.session.id);
    return { ok: true, value: { kind: "queued", turnId: setup.data.turn.id, sessionId: setup.data.session.id, fellBack: false } satisfies SendOutcome };
  }

  async #send(message: Extract<ComposerRequest, { type: "chat.send" }>, bindDraft?: (id: SessionId) => void): Promise<CallResult> {
    if (message.text.trimStart().startsWith("/")) return this.#command(message);
    const operationKey = `chat-${randomUUID()}`;
    const withAttachments = message.references.length > 0 || message.images.length > 0;
    if (message.mode === "steer" && message.sessionId !== null) {
      // Steering carries text only; the composer only offers it without attachments.
      if (withAttachments) return failure(400, "bad_request", this.#t("A steering message can't carry references or images. Queue it instead."));
      const steered = await this.#ports.call("steerSession", { params: { id: message.sessionId }, body: { prompt: message.text, operationKey } });
      if (steered.ok) {
        const steer = Steer.safeParse(steered.value);
        if (!steer.success) return failure(0, "invalid_response", steer.error.message);
        return { ok: true, value: { kind: "steered", steerId: steer.data.id, sessionId: steer.data.sessionId } satisfies SendOutcome };
      }
      // The turn finished before the message arrived: it becomes the next turn instead.
      if (steered.error.status !== 409) return steered;
      return this.#queue(message.sessionId, message, [], operationKey, true);
    }
    if (message.mode === "auto" && message.sessionId !== null && !withAttachments) {
      // Bind Auto to the assistant turn already observed in this owning session.
      const active = this.#store.state.activeSessionId === message.sessionId
        ? this.#store.state.messages.find(candidate => candidate.role === "assistant" && ["queued", "preparing", "calling_model", "running_tools", "awaiting_user"].includes(candidate.state ?? ""))
        : undefined;
      const expectedTurnId = active ? TurnId.parse(active.turnId) : null;
      const submitted = await this.#ports.call("autoSendSession", { params: { id: message.sessionId }, body: { expectedTurnId, input: { prompt: message.text, operationKey } } });
      if (!submitted.ok) return submitted;
      const parsed = AutoSendResult.safeParse(submitted.value);
      if (!parsed.success) return failure(0, "invalid_response", parsed.error.message);
      return { ok: true, value: parsed.data.kind === "steered"
        ? { kind: "steered", steerId: parsed.data.steer.id, sessionId: parsed.data.steer.sessionId } satisfies SendOutcome
        : { kind: "queued", turnId: parsed.data.turn.id, sessionId: parsed.data.turn.sessionId, fellBack: false } satisfies SendOutcome };
    }
    // Hold the blank chat until we can identify the session created by this send.
    if (message.sessionId === null && this.#store.state.activeSessionId === null) this.#store.startNew();
    // References are read first, so one that can't be read leaves no empty session behind.
    const references = await this.#resolve(message);
    if (!references.ok) return references;
    let sessionId = message.sessionId;
    if (sessionId === null) {
      const { defaults } = this.#store.state;
      const created = await this.#ports.call("createSession", { body: { agent: defaults.agent, model: defaults.model, effort: defaults.effort, mode: defaults.mode } });
      if (!created.ok) return created;
      const session = Session.safeParse(created.value);
      if (!session.success) return failure(0, "invalid_response", session.error.message);
      sessionId = session.data.id;
      if (this.#store.state.activeSessionId === null) {
        bindDraft?.(sessionId);
        await this.#store.select(sessionId);
      }
    }
    return this.#queue(sessionId, message, references.value, operationKey, false);
  }

  async #resolve(message: Extract<ComposerRequest, { type: "chat.send" }>): Promise<{ readonly ok: true; readonly value: ReferencePart[] } | Extract<CallResult, { ok: false }>> {
    try {
      return { ok: true, value: await this.#ports.resolve(message.references) };
    } catch (error) {
      return { ok: false, error: { status: 0, code: "reference_failed", message: error instanceof Error ? error.message : String(error) } };
    }
  }

  #command(message: Extract<ComposerRequest, { type: "chat.send" }>): Promise<CallResult> {
    if (message.references.length || message.images.length) return Promise.resolve(failure(400, "bad_request", this.#t("Slash commands do not take references or images. Send the command separately.")));
    const signature = JSON.stringify([message.sessionId, message.text, message.mode]);
    const cached = this.#commands.get(message.id);
    if (cached) return cached.signature === signature ? cached.result : Promise.resolve(failure(409, "conflict", this.#t("This command request ID was already used for different input.")));
    const result = this.#executeCommand(message).catch((error: unknown) => failure(0, "internal", error instanceof Error ? error.message : this.#t("The command could not be run.")));
    this.#commands.set(message.id, { signature, result });
    if (this.#commands.size > 128) this.#commands.delete(this.#commands.keys().next().value!);
    return result;
  }

  async #executeCommand(message: Extract<ComposerRequest, { type: "chat.send" }>): Promise<CallResult> {
    const match = /^\s*\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(message.text.trim());
    if (!match) return failure(400, "bad_request", this.#t("Choose a slash command."));
    const extension = await this.#ports.extensionCommand?.(match[1]!,match[2]??"",message.sessionId);
    if(extension!==undefined)return {ok:true,value:{kind:"output",text:extension,format:"text"}};
    const active = this.#store.state.activeSessionId;
    const selected = this.#store.state.sessions.find((session) => session.id === message.sessionId);
    const selection = selected ? { agent: selected.agent, model: selected.model, effort: selected.effort, mode: selected.mode } : this.#store.state.defaults;
    const body = { command: match[1], arguments: match[2] ?? "", operationKey: `slash-${this.#commandNamespace}-${message.id}`, selection };
    const result = await this.#ports.call(message.sessionId ? "executeCommand" : "executeGlobalCommand", message.sessionId ? { params: { id: message.sessionId }, body } : { body });
    if (!result.ok) return result;
    const parsed = CommandResult.safeParse(result.value);
    if (!parsed.success) return failure(0, "invalid_response", parsed.error.message);
    const value = parsed.data;
    if (value.kind === "export") {
      try { const saved = await this.#ports.save(value.export); return { ok: true, value: saved ? value : null }; }
      catch (error) { return failure(0, "write_failed", error instanceof Error ? error.message : this.#t("The export could not be saved.")); }
    }
    if (value.kind === "session" || value.kind === "turn") {
      const sessionId = value.kind === "session" ? value.session.id : value.turn.sessionId;
      const turn = value.kind === "session" ? value.turn : value.turn;
      await this.#store.refresh();
      if (this.#store.state.activeSessionId === active) await this.#store.select(sessionId);
      if (turn) return { ok: true, value: { kind: "queued", turnId: turn.id, sessionId, fellBack: false } satisfies SendOutcome };
    }
    return { ok: true, value };
  }

  async #queue(sessionId: SessionId, message: Extract<ComposerRequest, { type: "chat.send" }>, references: readonly ReferencePart[], operationKey: string, fellBack: boolean): Promise<CallResult> {
    const body = { prompt: message.text, operationKey, ...(references.length > 0 ? { references } : {}), ...(message.images.length > 0 ? { images: message.images } : {}) };
    const created = await this.#ports.call("createTurn", { params: { id: sessionId }, body });
    if (!created.ok) return created;
    const turn = Turn.safeParse(created.value);
    if (!turn.success) return failure(0, "invalid_response", turn.error.message);
    return { ok: true, value: { kind: "queued", turnId: turn.data.id, sessionId, fellBack } satisfies SendOutcome };
  }

  /**
   * Change a session, or with no session the defaults for new ones. A picked agent, model, or
   * effort also becomes the default for new sessions (R2.10: remember the last choice).
   */
  async #update(sessionId: SessionId | null, patch: Extract<ComposerRequest, { type: "chat.updateSession" }>["patch"]): Promise<CallResult> {
    const { defaults } = this.#store.state;
    let chosen: ChatSelection = {
      agent: patch.agent ?? defaults.agent,
      model: patch.model === undefined ? defaults.model : patch.model,
      effort: patch.effort === undefined ? defaults.effort : patch.effort,
      mode: patch.mode ?? defaults.mode,
    };
    const picksSelection = patch.agent !== undefined || patch.model !== undefined || patch.effort !== undefined || patch.mode !== undefined;
    if (sessionId !== null) {
      const updated = await this.#ports.call("updateSession", { params: { id: sessionId }, body: patch });
      if (!updated.ok) return updated;
      const session = Session.safeParse(updated.value);
      if (!session.success) return failure(0, "invalid_response", session.error.message);
      // The Core may have dropped an effort the new model doesn't support.
      chosen = { agent: session.data.agent, model: session.data.model, effort: session.data.effort, mode: session.data.mode };
      if (picksSelection) this.#remember(chosen);
      return { ok: true, value: session.data };
    }
    if (patch.title !== undefined || patch.pinned !== undefined) return failure(400, "bad_request", this.#t("There's no session to rename or pin yet."));
    if (picksSelection) this.#remember(chosen);
    return { ok: true, value: chosen };
  }

  /**
   * Answer a card (R2.12). The answered card goes into the store at once, so every view clears it
   * without waiting for the Core's event; the event that follows changes nothing.
   */
  async #answer(attentionId: Extract<ComposerRequest, { type: "chat.answerAttention" }>["attentionId"], answer: Extract<ComposerRequest, { type: "chat.answerAttention" }>["answer"]): Promise<CallResult> {
    const answered = await this.#ports.call("answerAttention", { params: { id: attentionId }, body: answer });
    if (!answered.ok) {
      // Answered differently, or cancelled, elsewhere: show the card as the Core has it now.
      if (answered.error.status === 409 || answered.error.status === 404) void this.#store.reloadAttention();
      return answered;
    }
    const card = Attention.safeParse(answered.value);
    if (!card.success) return failure(0, "invalid_response", card.error.message);
    this.#store.noteAttention(card.data);
    return { ok: true, value: card.data };
  }

  /**
   * "Restore to here" or its undo (R11.2). Once the Core has put the files back, every chat view
   * reloads the session, so the hidden messages go (or come back) before the result arrives.
   */
  async #rewind(sessionId: SessionId, request: Promise<CallResult>): Promise<CallResult> {
    const result = await request;
    if (!result.ok) return result;
    const session = Session.safeParse(result.value);
    if (!session.success) return failure(0, "invalid_response", session.error.message);
    await this.#store.reloadSession(sessionId);
    return { ok: true, value: session.data };
  }

  #remember(defaults: ChatSelection): void {
    this.#store.setDefaults(defaults);
    this.#ports.rememberDefaults(defaults);
  }

  async #export(sessionId: SessionId): Promise<CallResult> {
    const format = await this.#ports.chooseExportFormat();
    if (!format) return { ok: true, value: null };
    const exported = await this.#ports.call("exportSession", { params: { id: sessionId }, query: { format } });
    if (!exported.ok) return exported;
    const parsed = SessionExport.safeParse(exported.value);
    if (!parsed.success) return failure(0, "invalid_response", parsed.error.message);
    try {
      return { ok: true, value: await this.#ports.save(parsed.data) };
    } catch (error) {
      return failure(0, "write_failed", error instanceof Error ? error.message : String(error));
    }
  }
}
