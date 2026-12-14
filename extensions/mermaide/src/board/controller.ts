import { BoardSnapshot, WebviewToHost, type EventEnvelope, type HostToWebview } from "@mermaide/protocol";
import type { CoreCall } from "../chat/store.ts";
import { z } from "zod";

/** Installed only on the board panel; ordinary webviews cannot invoke native worktree actions. */
export function boardMessage(call: CoreCall, execute: (command: string, id: string) => Promise<unknown>) {
  return (port: { postMessage(message: HostToWebview): unknown }, raw: unknown): boolean => {
    if (typeof raw !== "object" || raw === null || !("type" in raw) || !["board.action","crew.action"].includes(String(raw.type))) return false;
    const parsed = WebviewToHost.safeParse(raw);
    const replyId = "id" in raw && typeof raw.id === "string" && raw.id.length <= 200 ? raw.id : undefined;
    void (async () => {
      try {
        if(parsed.success&&parsed.data.type==="crew.action"){await execute(`mermaide.crew.${parsed.data.request.action}`,"");port.postMessage({type:"result",id:parsed.data.id,result:{ok:true,value:null}});return;}
        if (!parsed.success || parsed.data.type !== "board.action") throw new Error("Invalid task board action.");
        const message = parsed.data, result = await call("getBoard", {});
        if (!result.ok) throw new Error(result.error.message);
        const snapshot = BoardSnapshot.parse(result.value), card = snapshot.cards.find(card => card.id === message.request.id);
        const allowed = card && ({ open: card.canOpen, review: card.canReview, merge: card.canMerge })[message.request.action];
        if(card?.source.kind==="crew"){if(!allowed||message.request.action!=="open")throw new Error("Crew items only support dashboard navigation.");await execute("mermaide.crew.openCard",card.id);port.postMessage({type:"result",id:message.id,result:{ok:true,value:null}});return;}
        if (!card?.worktreeId || !allowed) throw new Error("This task action is no longer available in this workspace.");
        await execute(`mermaide.worktrees.${message.request.action}`, card.worktreeId);
        port.postMessage({ type: "result", id: message.id, result: { ok: true, value: null } });
      } catch (error) {
        if (replyId) port.postMessage({ type: "result", id: replyId, result: { ok: false, error: { status: 409, code: "conflict", message: error instanceof Error ? error.message : "Task action failed." } } });
      }
    })();
    return true;
  };
}

const Stall = z.object({ epoch: z.uuid(), id: z.string().regex(/^bd_[a-f0-9]{32}$/), episode: z.number().int().positive() }).strict();
interface NoticeOptions {
  readonly snapshot: () => Promise<unknown>; readonly now?: () => number;
  readonly enabled: () => boolean; readonly focused: () => boolean;
  readonly show: (key: string) => Promise<boolean>; readonly open: () => Promise<void>;
}
export class BoardNotifications {
  readonly #options: NoticeOptions;
  readonly #seen = new Set<string>();
  #since: number;
  #generation = 0;
  #closed = false;
  constructor(options: NoticeOptions) { this.#options = options; this.#since = options.now?.() ?? Date.now(); }
  reset(): void { this.#generation++; this.#since = this.#options.now?.() ?? Date.now(); }
  dispose(): void { this.#closed = true; this.#generation++; }
  async handle(event: EventEnvelope): Promise<void> {
    if (this.#closed || event.type !== "mermaide.board.stalled" || Date.parse(event.at) < this.#since) return;
    const parsed = Stall.safeParse(event.data); if (!parsed.success) return;
    const notice = parsed.data, key = `${notice.epoch}:${notice.id}:${notice.episode}`;
    if (this.#seen.has(key)) return;
    this.#seen.add(key); while (this.#seen.size > 1000) this.#seen.delete(this.#seen.values().next().value!);
    if (!this.#options.enabled() || this.#options.focused()) return;
    const generation = this.#generation;
    try {
      const snapshot = BoardSnapshot.parse(await this.#options.snapshot());
      const card = snapshot.cards.find(card => card.id === notice.id);
      if (this.#closed || generation !== this.#generation || snapshot.epoch !== notice.epoch || !card?.activity.stalled || card.activity.episode !== notice.episode || card.column !== "working" || !this.#options.enabled() || this.#options.focused()) return;
      if (await this.#options.show(key) && !this.#closed && generation === this.#generation) await this.#options.open();
    } catch { /* Missing/foreign/stale state is never permission to show an advisory. */ }
  }
}
