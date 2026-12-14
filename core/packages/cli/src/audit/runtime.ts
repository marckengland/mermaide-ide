import { createHash } from "node:crypto";
import { ActionAuditLog, AuditUnavailable, AuditBusy } from "@mermaide/storage";
import { AuditAction, AuditStatus, SessionId, TurnId, AttentionId, type AuditInput, type AuditHealth } from "@mermaide/protocol";
export const auditSubject = (value: string) => createHash("sha256").update(value).digest("hex");
/** Closed projection only: never spread an event payload into retained evidence. */
export class ActionAuditRuntime {
  #failed = false;
  readonly #pending: AuditInput[] = [];
  readonly log: ActionAuditLog;
  readonly workspace: string;
  constructor(log: ActionAuditLog, workspace: string) { this.log=log;this.workspace=workspace; }
  require(input: AuditInput): void {
    if (this.#failed) throw new AuditUnavailable();
    try {
      const deadline=performance.now()+5000;
      while(this.#pending.length){if(performance.now()>deadline)throw new AuditBusy();this.log.append(this.workspace,this.#pending[0]!);this.#pending.shift();}
      this.log.append(this.workspace, input);
    } catch(error) { if(error instanceof AuditBusy)throw error;this.#failed = true; throw new AuditUnavailable(); }
  }
  health(signal?: AbortSignal): AuditHealth {
    const health = this.log.verify(signal ? { signal } : {});
    return this.#localHealth(health);
  }
  #localHealth(health:AuditHealth):AuditHealth {
    return health.complete && (this.#failed || this.#pending.length>0) ? {...health,state:this.#failed?"unavailable":"pending",complete:false}:health;
  }
  page(query:Parameters<ActionAuditLog["page"]>[1]) {
    const page=this.log.page(this.workspace,query),integrity=this.#localHealth(page.integrity);return integrity.complete?page:{integrity,entries:[],next:null};
  }
  observe(event: { type: string; data: unknown }): void {
    if (["turn.delta", "turn.reasoning"].includes(event.type)) return;
    const data = event.data as Record<string, unknown>;
    const session = SessionId.safeParse(data.sessionId), turn = TurnId.safeParse(data.turnId);
    let input: AuditInput = {kind:"core.event",phase:"observed",subject:auditSubject(event.type),session:session.success?session.data:null,turn:turn.success?turn.data:null};
    if (event.type === "session.created" || event.type === "session.ended" || event.type === "core.stopped" || event.type === "core.started") input = {...input,kind:event.type};
    else if (event.type === "turn.state") input = {...input,kind:"turn.state",status:AuditStatus.safeParse(data.to).data??"other"};
    else if (event.type === "turn.tool_call") input = {...input,kind:"tool.state",action:AuditAction.safeParse(data.name).data??"other",status:AuditStatus.safeParse(data.status).data??"other",subject:typeof data.toolCallId==="string"?auditSubject(data.toolCallId):null};
    else if (event.type === "model.usage") input = {...input,kind:"model.usage",subject:typeof data.callId==="string"?auditSubject(data.callId):null};
    else if (event.type === "mermaide.attention") {
      const card=data.attention as Record<string,unknown>, id=AttentionId.safeParse(card.id), s=SessionId.safeParse(card.sessionId), t=TurnId.safeParse(card.turnId);
      input={kind:"attention.state",phase:"observed",attention:id.success?id.data:null,session:s.success?s.data:null,turn:t.success?t.data:null,status:AuditStatus.safeParse(card.status).data??"other"};
    }
    try { this.require(input); } catch(error) {
      if(error instanceof AuditBusy && this.#pending.length<256)this.#pending.push(input);
      else this.#failed=true; // A failed or overflowing observation queue blocks subsequent work.
    }
  }
}
