import { CodeReviewRun,CodeReviewPage,CodeReviewSettings,PutCodeReviewSettings,type SessionId } from "@mermaide/protocol";
import { z } from "zod";
import type { Db } from "./database.ts";
export interface ReviewSourceFrame {readonly before:string|null;readonly after:string|null;}
export type ReviewSourceFrames=Readonly<Record<string,ReviewSourceFrame>>;
const frames=z.record(z.string(),z.object({before:z.string().max(1048576).nullable(),after:z.string().max(1048576).nullable()}).strict());
export class CodeReviewStoreError extends Error {readonly kind:"conflict"|"invalid_input"|"not_found";constructor(kind:"conflict"|"invalid_input"|"not_found",message:string){super(message);this.kind=kind;}}
export function createCodeReviewStore(db:Db) {
 const settings=():CodeReviewSettings=>{const row=db.prepare("SELECT data FROM code_review_settings WHERE key='workspace'").get() as {data:string}|undefined;return row?CodeReviewSettings.parse(JSON.parse(row.data)):{revision:0,onStop:false,specTask:false,mode:"code"};};
 const get=(id:string):CodeReviewRun|undefined=>{const row=db.prepare("SELECT data FROM code_review_run WHERE id=?").get(id) as {data:string}|undefined;return row?CodeReviewRun.parse(JSON.parse(row.data)):undefined;};
 const put=(raw:CodeReviewRun,source?:ReviewSourceFrames,operation?:{key:string;requestHash:string}):void=>{
  const run=CodeReviewRun.parse(raw),text=JSON.stringify(run),metadataBytes=Buffer.byteLength(text),terminal=!["queued","running"].includes(run.state);
  // Growing evidence leaves room for interruption, stale status and group failure receipts.
  if(metadataBytes>1048576-(terminal?0:8192))throw new CodeReviewStoreError("invalid_input","Review metadata exceeds 1 MiB.");
  db.transaction(()=>{const prior=get(run.id),quota=db.prepare("SELECT COUNT(*) AS count,COALESCE(SUM(length(CAST(data AS BLOB))+length(CAST(source AS BLOB))),0) AS bytes FROM code_review_run").get() as {count:number;bytes:number};
   if(prior){if(run.unknownAuthors!==prior.unknownAuthors||run.sessionId!==prior.sessionId||run.sourceHash!==prior.sourceHash||run.configurationHash!==prior.configurationHash||JSON.stringify(run.target)!==JSON.stringify(prior.target)||JSON.stringify(run.files)!==JSON.stringify(prior.files)||JSON.stringify(run.reviewers)!==JSON.stringify(prior.reviewers)||JSON.stringify(run.authors)!==JSON.stringify(prior.authors))throw new CodeReviewStoreError("conflict","Review source or owner identity cannot change.");if(run.revision!==prior.revision+1)throw new CodeReviewStoreError("conflict","Review revision changed.");const previous=db.prepare("SELECT length(CAST(data AS BLOB)) AS bytes FROM code_review_run WHERE id=?").get(run.id) as {bytes:number};if(quota.bytes-previous.bytes+metadataBytes+(terminal?0:quota.count*8192)>64*1024*1024)throw new CodeReviewStoreError("invalid_input","Review history exceeds its storage limit; remove old review sessions before retrying.");db.prepare("UPDATE code_review_run SET revision=?,state=?,data=? WHERE id=? AND revision=?").run(run.revision,run.state,text,run.id,prior.revision);return;}
   if(run.revision!==0||!source)throw new CodeReviewStoreError("invalid_input","A new review requires its captured source and initial revision.");
   const captured=frames.parse(source),encoded=JSON.stringify(captured);if(JSON.stringify(Object.keys(captured).sort())!==JSON.stringify(run.files.map(f=>f.path).sort()))throw new CodeReviewStoreError("invalid_input","Review source frames do not match the declared files.");
   if(Buffer.byteLength(encoded)>2*1024*1024)throw new CodeReviewStoreError("invalid_input","Review source exceeds 2 MiB.");
   if(quota.count>=5000||quota.bytes+metadataBytes+Buffer.byteLength(encoded)+(quota.count+1)*8192>64*1024*1024)throw new CodeReviewStoreError("invalid_input","Review history exceeds its storage limit; remove old review sessions before retrying.");
   db.prepare("INSERT INTO code_review_run VALUES(?,?,?,?,?,?,?,?,?)").run(run.id,run.sessionId,run.revision,run.state,operation?.key??null,operation?.requestHash??null,run.createdAt,text,encoded);
  }).immediate();
 };
 return {
  get,put,settings,
  configure(raw:PutCodeReviewSettings):CodeReviewSettings {const input=PutCodeReviewSettings.parse(raw);return db.transaction(()=>{const prior=settings();if(prior.revision!==input.expectedRevision)throw new CodeReviewStoreError("conflict","Review settings changed; reload before saving.");const value=CodeReviewSettings.parse({onStop:input.onStop,specTask:input.specTask,mode:input.mode,revision:prior.revision+1});db.prepare("INSERT INTO code_review_settings VALUES('workspace',?) ON CONFLICT(key) DO UPDATE SET data=excluded.data").run(JSON.stringify(value));return value;}).immediate();},
  operation(key:string,requestHash:string){const row=db.prepare("SELECT request_hash,data FROM code_review_run WHERE operation_key=?").get(key) as {request_hash:string;data:string}|undefined;if(!row)return undefined;if(row.request_hash!==requestHash)throw new CodeReviewStoreError("conflict","This operation key belongs to a different review request.");return CodeReviewRun.parse(JSON.parse(row.data));},
  source(id:string,path:string,side:"before"|"after"):string|undefined {const row=db.prepare("SELECT source FROM code_review_run WHERE id=?").get(id) as {source:string}|undefined;if(!row)return undefined;const value=frames.parse(JSON.parse(row.source));return Object.hasOwn(value,path)?value[path]![side]??"":undefined;},
  list(session?:SessionId){const rows=db.prepare(`SELECT data FROM code_review_run ${session?"WHERE session_id=?":""} ORDER BY created_at DESC,id DESC LIMIT 11`).all(...(session?[session]:[])) as {data:string}[];const {runs,truncated}=CodeReviewPage.parse({runs:rows.slice(0,10).map(row=>JSON.parse(row.data)),truncated:rows.length>10});return{runs,truncated};},
  recover():number {return db.transaction(()=>{const rows=db.prepare("SELECT data FROM code_review_run WHERE state IN ('queued','running')").all() as {data:string}[];for(const row of rows){const run=CodeReviewRun.parse(JSON.parse(row.data));put({...run,revision:run.revision+1,state:"interrupted",verdict:"incomplete",problem:"Core restarted before review completed. Start a new review; unfinished model work is not replayed.",updatedAt:new Date().toISOString()});}return rows.length;}).immediate();},
 };
}
export type CodeReviewStore=ReturnType<typeof createCodeReviewStore>;
