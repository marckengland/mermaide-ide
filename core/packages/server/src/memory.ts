import type {MemorySourceInfo,SessionId,TurnId,MemoryOutcomeRequest,MemoryOutcome,MemoryDraft,MemorySettings,MemoryList,MemoryRecord,DraftMemory} from "@mermaide/protocol";
import type {z} from "zod";
export interface MemoryPort {
 /** Cancel and drain the session's background lesson work. */
 stop?(session:SessionId):Promise<void>;
 sourceInfo(session:SessionId,turn?:TurnId):MemorySourceInfo;
 outcome(input:z.input<typeof MemoryOutcomeRequest>):Promise<MemoryOutcome>;
 list():z.infer<typeof MemoryList>;
 configure(input:MemorySettings):MemorySettings;
 propose(input:MemoryDraft):MemoryRecord;
 draft(input:z.input<typeof DraftMemory>):Promise<MemoryRecord>;
 edit(id:string,input:unknown):MemoryRecord;
 review(id:string,input:unknown):MemoryRecord;
 remove(id:string,input:unknown):{removed:boolean};
}
