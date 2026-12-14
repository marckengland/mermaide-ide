import { CompanionSessionSnapshot, CompanionSessionList, SessionId, type CompanionReply, type CompanionPushRegistration, type PhoneCommand, type PhoneState } from "@mermaide/companion";

type Session = ReturnType<typeof CompanionSessionSnapshot.parse>;
type Preview = Session["attention"][number];
interface Port { request(command: PhoneCommand): Promise<CompanionReply>; start(): Promise<void>; pause(): Promise<void>; pair(code: string): Promise<void>; forget(): Promise<void>; close(): Promise<void> }
export interface CompanionViewState { link: PhoneState; sessions: ReturnType<typeof CompanionSessionList.parse>; page: string | null; activeSessionId: string | null; session: Session | null; busy: boolean; loading: boolean; error: string | null; notice: "sent" | "answered" | "ended" | "handoff" | "notifications" | null; handoff: string | null }

export class CompanionModel {
  #port: Port;
  #listeners = new Set<() => void>();
  #epoch = 0;
  #list = 0;
  #operation = 0;
  #before: number | undefined;
  #closed = false;
  #refreshing = false;
  #again = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #state: CompanionViewState = { link: { state: "unpaired", relayUrl: null, routeId: null, device: null, error: null }, sessions: { sessions: [], cursor: null }, page: null, activeSessionId: null, session: null, busy: false, loading: false, error: null, notice: null, handoff: null };
  constructor(port: Port) { this.#port = port; }
  get state(): CompanionViewState { return this.#state; }
  getSnapshot = (): CompanionViewState => this.#state;
  subscribe = (listener: () => void): (() => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  #set(patch: Partial<CompanionViewState>): void { if (this.#closed) return; this.#state = { ...this.#state, ...patch }; for (const listener of this.#listeners) listener(); }
  #ready(): boolean { return !this.#closed && this.#state.link.state === "paired"; }
  #current(epoch: number, id?: string): boolean { return this.#ready() && epoch === this.#epoch && (id === undefined || id === this.#state.activeSessionId); }
  #clear(): void { this.#epoch++; this.#operation++; this.#list++; this.#before = undefined; this.#set({ sessions: { sessions: [], cursor: null }, page: null, activeSessionId: null, session: null, busy: false, loading: false, error: null, notice: null, handoff: null }); }

  link(link: PhoneState): void {
    if (link.routeId !== this.#state.link.routeId) this.#clear();
    else if (link.state !== "paired") { this.#set({ session: null, sessions: { sessions: [], cursor: null }, notice: null, loading: false, ...(this.#state.busy ? { error: "unavailable" } : {}) }); }
    this.#set({ link });
  }
  async start(): Promise<void> { try { await this.#port.start(); } catch { this.#set({ error: "storage" }); } }
  async pair(code: string): Promise<boolean> { this.#clear(); try { await this.#port.pair(code); return true; } catch { this.#set({ error: "pairing" }); return false; } }
  async pause(): Promise<void> { this.#epoch++; this.#set({ session: null, sessions: { sessions: [], cursor: null }, notice: null, ...(this.#state.busy ? { error: "unavailable" } : {}) }); try { await this.#port.pause(); } catch { this.#set({ error: "unavailable" }); } }
  async forget(): Promise<void> { this.#clear(); try { await this.#port.forget(); } catch { this.#set({ error: "storage" }); } }
  async close(): Promise<void> { this.#closed = true; this.#epoch++; if (this.#timer) clearTimeout(this.#timer); this.#listeners.clear(); await this.#port.close(); }

  async sessions(cursor?: string): Promise<void> {
    if (!this.#ready()) return;
    const epoch = this.#epoch, list = ++this.#list;
    try {
      const result = await this.#port.request({ type: "list_sessions", ...(cursor ? { cursor } : {}) });
      if (!this.#current(epoch) || list !== this.#list) return;
      if (result.type !== "sessions") { this.#set({ error: result.type === "error" ? result.code : "unavailable" }); return; }
      this.#set({ sessions: CompanionSessionList.parse(result.data), page: cursor ?? null });
    } catch { if (this.#current(epoch) && list === this.#list) this.#set({ error: "unavailable" }); }
  }
  async #read(id: string, epoch: number, before?: number): Promise<void> {
    try {
      const result = await this.#port.request({ type: "read_session", sessionId: SessionId.parse(id), ...(before === undefined ? {} : { before }) });
      if (!this.#current(epoch, id)) return;
      if (result.type !== "session" || result.data.session.id !== id) { this.#set({ loading: false, error: result.type === "error" ? result.code : "unavailable" }); return; }
      this.#set({ session: CompanionSessionSnapshot.parse(result.data), loading: false });
    } catch { if (this.#current(epoch, id)) this.#set({ loading: false, error: "unavailable" }); }
  }
  async select(id: string): Promise<void> {
    if (!this.#ready() || !SessionId.safeParse(id).success) return;
    const epoch = ++this.#epoch; this.#before = undefined;
    this.#set({ activeSessionId: id, session: null, loading: true, error: null, notice: null, handoff: null });
    try {
      const result = await this.#port.request({ type: "attach", target: "phone", sessionId: SessionId.parse(id) });
      if (!this.#current(epoch, id)) return;
      if (result.type !== "accepted" || result.sessionId !== id) { this.#set({ loading: false, error: result.type === "error" ? result.code : "unavailable" }); return; }
      await this.#read(id, epoch);
    } catch { if (this.#current(epoch, id)) this.#set({ loading: false, error: "unavailable" }); }
  }
  back(): void { this.#epoch++; this.#set({ activeSessionId: null, session: null, notice: null, error: null, loading: false }); }
  async history(before?: number): Promise<void> { if (!this.#ready() || !this.#state.activeSessionId) return; this.#before = before; const epoch = ++this.#epoch; this.#set({ loading: true, error: null }); await this.#read(this.#state.activeSessionId, epoch, before); }
  async refresh(): Promise<void> {
    if (!this.#ready()) return;
    if (this.#refreshing) { this.#again = true; return; }
    this.#refreshing = true;
    try {
      do { this.#again = false; const epoch = this.#epoch, id = this.#state.activeSessionId; await Promise.all([this.sessions(this.#state.page ?? undefined), id ? this.#read(id, epoch, this.#before) : Promise.resolve()]); } while (this.#again && this.#ready());
    } finally { this.#refreshing = false; }
  }
  event(reply: Extract<CompanionReply, { type: "changed" | "handoff" }>): void {
    if (!this.#ready()) return;
    if (reply.type === "handoff") { this.#set({ handoff: reply.sessionId }); return; }
    if (this.#timer) return;
    this.#timer = setTimeout(() => { this.#timer = undefined; void this.refresh(); }, 250);
  }
  async #mutate(command: PhoneCommand, notice: NonNullable<CompanionViewState["notice"]>): Promise<boolean> {
    if (!this.#ready() || this.#state.busy) return false;
    const epoch = this.#epoch, id = this.#state.activeSessionId, operation = ++this.#operation;
    this.#set({ busy: true, error: null, notice: null });
    try {
      const result = await this.#port.request(command);
      if (!this.#current(epoch) || id !== this.#state.activeSessionId) return false;
      if (command.type === "register_push" ? result.type !== "registered" : result.type !== "accepted") { this.#set({ error: result.type === "error" ? result.code : "unavailable" }); return false; }
      if (result.type === "accepted" && id !== null && result.sessionId !== id) { this.#set({ error: "unavailable" }); return false; }
      this.#set({ notice, error: null }); if (id) await this.#read(id, epoch, this.#before); return this.#current(epoch);
    } catch { if (this.#current(epoch)) this.#set({ error: "unavailable" }); return false; }
    finally { if (!this.#closed && operation === this.#operation) this.#set({ busy: false }); }
  }
  reply(text: string): Promise<boolean> { const id = this.#state.activeSessionId; return id && text.trim() ? this.#mutate({ type: "submit_reply", sessionId: SessionId.parse(id), text }, "sent") : Promise.resolve(false); }
  answer(preview: Preview, optionId: string | null, text: string | null): Promise<boolean> {
    const id = this.#state.activeSessionId;
    const current = this.#state.session?.attention.find(item => item.reviewable && preview.reviewable && item.card.id === preview.card.id && item.reviewDigest === preview.reviewDigest);
    if (!preview.reviewable || !current?.reviewable || !id || preview.card.sessionId !== id) { this.#set({ error: "stale" }); return Promise.resolve(false); }
    if (optionId !== null && !preview.card.options.some(option => option.id === optionId) || text !== null && (!preview.card.allowText || !text.trim()) || optionId === null && text === null || preview.card.kind === "budget" && optionId === "raise" && (text === null || !text.trim() || !Number.isFinite(Number(text)) || Number(text) <= 0)) { this.#set({ error: "invalid" }); return Promise.resolve(false); }
    return this.#mutate({ type: "answer_attention", sessionId: SessionId.parse(id), attentionId: preview.card.id, reviewDigest: preview.reviewDigest, answer: { optionId, text } }, "answered");
  }
  registerPush(registration: CompanionPushRegistration): Promise<boolean> { return this.#mutate({ type: "register_push", registration }, "notifications"); }
  endSession(): Promise<boolean> { const id = this.#state.activeSessionId; return id ? this.#mutate({ type: "stop", sessionId: SessionId.parse(id) }, "ended") : Promise.resolve(false); }
  openDesktop(): Promise<boolean> { const id = this.#state.activeSessionId; return id ? this.#mutate({ type: "attach", sessionId: SessionId.parse(id), target: "desktop" }, "handoff") : Promise.resolve(false); }
}
