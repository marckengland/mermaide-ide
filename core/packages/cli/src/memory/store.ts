import {randomBytes} from "node:crypto";
import {join} from "node:path";
import {lstatSync,unlinkSync,writeFileSync} from "node:fs";
import {MemoryDraft,MemoryOutcome,MemoryOutcomeRequest,MemoryRecord,MemorySettings,ReviewMemory,EditMemory,RemoveMemory} from "@mermaide/protocol";
import {openDatabase,migrate,type Db} from "@mermaide/storage";
import {verifyWindowsPrivatePath} from "../../../storage/src/windows-privacy.ts";
import {memoryDigest,memoryDirectory,readMemoryFile,publishMemoryFile,serializeMemory,parseMemory} from "./files.ts";
interface Options {configDir:string;dataDir:string;repo:string;clock?:()=>number;hasSecrets(text:string):boolean}
interface Stored {evidenceRepo?:string;id:string;owner:string;repo:string|null;draft:MemoryDraft;revision:number;status:"proposed"|"approved"|"rejected";updated:string;approvedHash:string|null;baseHash:string|null}
const defaults:MemorySettings={enabled:false,autoLessons:false,byteBudget:8192,topK:20};
const problem=(message:string,kind="conflict")=>Object.assign(Error(message),{kind});
export const memoryMigrations=[{version:1,name:"reviewed_memory",sql:`CREATE TABLE memory_entries (id TEXT PRIMARY KEY, repo TEXT, record TEXT NOT NULL CHECK(json_valid(record))) STRICT; CREATE INDEX memory_repo ON memory_entries(repo,id); CREATE TABLE memory_settings (repo TEXT PRIMARY KEY, settings TEXT NOT NULL CHECK(json_valid(settings))) STRICT;`},{version:2,name:"reviewed_lessons",sql:`CREATE TABLE memory_outcomes (repo TEXT NOT NULL, session TEXT NOT NULL, turn TEXT NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL CHECK(json_valid(record)), PRIMARY KEY(repo,session,turn,revision)) STRICT; CREATE TABLE lesson_triggers (repo TEXT NOT NULL, session TEXT NOT NULL, turn TEXT NOT NULL, trigger TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(repo,session,turn,trigger,revision)) STRICT; CREATE TABLE lesson_applications (repo TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL, session TEXT NOT NULL, turn TEXT NOT NULL, PRIMARY KEY(repo,id,digest,session,turn)) STRICT;`}];
/** The same bounded reviewed-entry representation is used by recall and request preparation. */
export function memoryEntryText(entry:MemoryRecord):string{
 const draft=entry.draft;if(!draft)return "";
 return `[Reviewed memory ${entry.id}; ${draft.scope}; ${draft.kind}]\n${draft.content}\n${draft.lesson?`Applicability: ${draft.lesson.applicability}\nAction: ${draft.lesson.action}\nVerification: ${draft.lesson.verificationMethod}\n`:""}`;
}
/** Markdown is the editable source. Trust is a separate, private exact-content receipt. */
export class MemoryStore {
 readonly #options:Options;readonly #directory:string;readonly #db:Db;
 constructor(options:Options){
  this.#options=options;this.#directory=memoryDirectory(options.configDir,"memory");const state=memoryDirectory(options.dataDir,"memory"),file=join(state,"index.db");
  const verify=()=>{if(process.platform==="win32")verifyWindowsPrivatePath(file,false);const stat=lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||process.platform!=="win32"&&((stat.mode&0o077)!==0||stat.uid!==process.getuid?.()))throw Error("Unsafe memory approval index.");};
  try{verify();}catch(error){if(typeof error!=="object"||error===null||!("code" in error)||error.code!=="ENOENT")throw error;try{writeFileSync(file,"",{flag:"wx",mode:0o600});}catch(race){if(typeof race!=="object"||race===null||!("code" in race)||race.code!=="EEXIST")throw race;}verify();}
  this.#db=openDatabase(file);try{migrate(this.#db,memoryMigrations);}catch(error){this.#db.close();throw error;}
 }
 close(){this.#db.close();}
 #now(){return new Date((this.#options.clock??Date.now)()).toISOString();}
 #file(id:string){return join(this.#directory,id+".md");}
 #row(id:string):Stored|undefined{const row=this.#db.prepare("SELECT record FROM memory_entries WHERE id=? AND (repo=? OR repo IS NULL)").get(id,this.#options.repo) as {record:string}|undefined;return row?JSON.parse(row.record) as Stored:undefined;}
 #save(row:Stored){if(Buffer.byteLength(serializeMemory(row.id,row.repo,row.draft,row.updated))>65536)throw problem("Memory exceeds its encoded byte bound.","invalid_input");this.#db.prepare("INSERT INTO memory_entries(id,repo,record) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET repo=excluded.repo,record=excluded.record").run(row.id,row.status==="approved"&&row.draft.scope==="global"?null:row.owner,JSON.stringify(row));}
 #strings(value:unknown):string[]{if(typeof value==="string")return [value];if(Array.isArray(value))return value.flatMap(item=>this.#strings(item));if(value&&typeof value==="object")return Object.values(value).flatMap(item=>this.#strings(item));return [];}
 #safe(draft:MemoryDraft):MemoryDraft{const value=MemoryDraft.parse(draft);if([...this.#strings(value),JSON.stringify(value)].some(text=>this.#options.hasSecrets(text)))throw problem("Memory containing secrets is rejected.","invalid_input");return value;}
 #inspect(row:Stored):MemoryRecord{
  const file=this.#file(row.id),base={id:row.id,revision:row.revision,repo:row.repo,updated:row.updated,applications:Number((this.#db.prepare("SELECT count(*) AS count FROM lesson_applications WHERE repo=? AND id=?").get(this.#options.repo,row.id) as {count:number}).count)};
  if(row.status!=="approved"){
   const digest=memoryDigest(serializeMemory(row.id,row.repo,row.draft,row.updated));
   try{return {...base,status:row.status,draft:this.#safe(row.draft),digest,file:row.baseHash===null?null:file};}catch{return {...base,status:"invalid",draft:null,digest,file:row.baseHash===null?null:file};}
  }
  try{
   const text=readMemoryFile(file);if(text===null)throw Error("Missing source.");const digest=memoryDigest(text);if(digest!==row.approvedHash&&row.draft.scope==="global"&&row.owner!==this.#options.repo)return {...base,status:"changed",draft:null,digest,file};
   const draft=this.#safe(parseMemory(text,row.id,row.repo,row.draft.scope));
   return {...base,status:digest!==row.approvedHash?"changed":this.#supported(draft,row.evidenceRepo??row.owner)?"approved":"unsupported",draft,digest,file};
  }catch{return {...base,status:"invalid",draft:null,digest:row.approvedHash??"0".repeat(64),file};}
 }
 get(id:string):MemoryRecord|undefined{const row=this.#row(id);return row?this.#inspect(row):undefined;}
 settings():MemorySettings{const row=this.#db.prepare("SELECT settings FROM memory_settings WHERE repo=?").get(this.#options.repo) as {settings:string}|undefined;return row?MemorySettings.parse(JSON.parse(row.settings)):{...defaults};}
 configure(input:MemorySettings):MemorySettings{const value=MemorySettings.parse(input);this.#db.prepare("INSERT INTO memory_settings(repo,settings) VALUES(?,?) ON CONFLICT(repo) DO UPDATE SET settings=excluded.settings").run(this.#options.repo,JSON.stringify(value));return value;}
 list(){
  const rows=this.#db.prepare("SELECT record FROM memory_entries WHERE repo=? OR repo IS NULL ORDER BY id LIMIT 200").all(this.#options.repo) as {record:string}[];
  const entries=rows.map(row=>this.#inspect(JSON.parse(row.record) as Stored));
  return {settings:this.settings(),entries,outcomes:(this.#db.prepare("SELECT record FROM memory_outcomes WHERE repo=? ORDER BY rowid DESC LIMIT 100").all(this.#options.repo) as {record:string}[]).map(row=>MemoryOutcome.parse(JSON.parse(row.record))),problems:entries.filter(item=>item.status==="invalid").slice(0,20).map(item=>`Memory entry ${item.id} needs repair; its content is not loaded.`)};
 }
 propose(input:MemoryDraft):MemoryRecord{return this.#db.transaction(()=>{
  const draft=this.#safe(input);this.#assertLesson(draft);if(this.list().entries.length>=200)throw problem("Remove a memory entry before adding another.","invalid_input");
  const row:Stored={id:"mem_"+randomBytes(16).toString("hex"),owner:this.#options.repo,repo:draft.scope==="repo"?this.#options.repo:null,draft,revision:1,status:"proposed",updated:this.#now(),approvedHash:null,baseHash:null};this.#save(row);return this.#inspect(row);
 }).immediate();}
 edit(id:string,input:unknown):MemoryRecord{return this.#db.transaction(()=>{
  const parsed=EditMemory.parse(input);if(parsed.draft.lesson?.supersedes.includes(id))throw problem("A lesson cannot supersede itself.","invalid_input");const row=this.#row(id);if(!row)throw problem("No such memory entry.","not_found");const current=this.#inspect(row);
  if(current.revision!==parsed.revision||current.digest!==parsed.digest)throw problem("Memory changed; reload before editing.");
  const draft=this.#safe(parsed.draft);const sameSource=JSON.stringify(draft.lesson?.source)===JSON.stringify(row.draft.lesson?.source),evidenceRepo=sameSource?row.evidenceRepo??row.owner:this.#options.repo;this.#assertLesson(draft,evidenceRepo);if(draft.scope!==row.draft.scope)throw problem("Propose a separate entry to change its scope.","invalid_input");
  let baseHash=row.baseHash;if(row.status==="approved")baseHash=current.status==="invalid"?row.approvedHash:current.digest;
  const updated:Stored={...row,evidenceRepo,owner:this.#options.repo,draft,status:"proposed",revision:row.revision+1,updated:this.#now(),approvedHash:null,baseHash};this.#save(updated);return this.#inspect(updated);
 }).immediate();}
 review(id:string,input:unknown):MemoryRecord{return this.#db.transaction(()=>{
  const parsed=ReviewMemory.parse(input),row=this.#row(id);if(!row)throw problem("No such memory entry.","not_found");const current=this.#inspect(row);
  if(current.revision!==parsed.revision||current.digest!==parsed.digest)throw problem("Memory changed; reload before reviewing.");
  if(parsed.decision==="reject"){const rejected:Stored={...row,evidenceRepo:row.evidenceRepo??row.owner,owner:this.#options.repo,status:"rejected",revision:row.revision+1,approvedHash:null,baseHash:row.status==="approved"?current.digest:row.baseHash};this.#save(rejected);return this.#inspect(rejected);}
  if(this.#db.prepare("SELECT 1 FROM memory_entries,json_each(memory_entries.record,'$.draft.lesson.supersedes') AS superseded WHERE (memory_entries.repo=? OR memory_entries.repo IS NULL) AND json_extract(memory_entries.record,'$.status')='approved' AND superseded.value=? LIMIT 1").get(this.#options.repo,id))throw problem("Superseded memory requires a new proposal before reactivation.","invalid_input");
  if(current.draft?.lesson?.supersedes.includes(id))throw problem("A lesson cannot supersede itself.","invalid_input");
  if(!current.draft||current.status==="invalid")throw problem("Repair the memory source before approving it.","invalid_input");
  if(current.draft.scope==="global"&&!parsed.allowGlobal)throw problem("Global memory requires explicit approval for every repository.","invalid_input");
  const draft=this.#safe(current.draft);this.#assertLesson(draft,row.evidenceRepo??row.owner);let digest=current.digest;
  if(row.status!=="approved"){
   const text=serializeMemory(id,row.repo,draft,row.updated);publishMemoryFile(this.#file(id),text,row.baseHash);digest=memoryDigest(text);
  }else{
   const text=readMemoryFile(this.#file(id));if(text===null||memoryDigest(text)!==current.digest)throw problem("Memory source changed before approval.");
  }
  const approved:Stored={...row,draft,status:"approved",revision:row.revision+1,approvedHash:digest,baseHash:digest};this.#save(approved);for(const id of draft.lesson?.supersedes??[]){const old=this.#row(id);if(old)this.#save({...old,status:"rejected",approvedHash:null,revision:old.revision+1,baseHash:old.approvedHash??old.baseHash});}return this.#inspect(approved);
 }).immediate();}
 remove(id:string,input:unknown):{removed:boolean}{return this.#db.transaction(()=>{
  const parsed=RemoveMemory.parse(input),row=this.#row(id);if(!row)throw problem("No such memory entry.","not_found");const current=this.#inspect(row);if(current.revision!==parsed.revision||current.digest!==parsed.digest)throw problem("Memory changed; reload before deleting.");
  // Invalidate trust before removing the file. A crash or failed unlink can leave only inactive bytes.
  this.#save({...row,status:"rejected",approvedHash:null});try{unlinkSync(this.#file(id));}catch(error){if(typeof error!=="object"||error===null||!("code" in error)||error.code!=="ENOENT")throw error;}
  this.#db.prepare("DELETE FROM lesson_applications WHERE id=?").run(id);this.#db.prepare("DELETE FROM memory_entries WHERE id=?").run(id);return {removed:true};
 }).immediate();}
 tracksOutcome(session:string,turn:string):boolean{return this.outcome(session,turn)!==null||Boolean(this.#db.prepare("SELECT 1 FROM memory_entries WHERE (repo=? OR repo IS NULL) AND json_extract(record,'$.draft.lesson.source.sessionId')=? AND (json_extract(record,'$.draft.lesson.source.turnId')=? OR json_extract(record,'$.draft.lesson.source.failureTurnId')=?) LIMIT 1").get(this.#options.repo,session,turn,turn));}
 outcome(session:string,turn:string,repo=this.#options.repo):MemoryOutcome|null{const row=this.#db.prepare("SELECT record FROM memory_outcomes WHERE repo=? AND session=? AND turn=? ORDER BY revision DESC LIMIT 1").get(repo,session,turn) as {record:string}|undefined;return row?MemoryOutcome.parse(JSON.parse(row.record)):null;}
 outcomeHistory(session:string,turn:string):MemoryOutcome[]{return (this.#db.prepare("SELECT record FROM memory_outcomes WHERE repo=? AND session=? AND turn=? ORDER BY revision").all(this.#options.repo,session,turn) as {record:string}[]).map(row=>MemoryOutcome.parse(JSON.parse(row.record)));}
 recordOutcome(input:unknown):MemoryOutcome{return this.#db.transaction(()=>{const raw=input as Record<string,unknown>,{sourceDigest,...body}=raw;const request=MemoryOutcomeRequest.parse(body),previous=this.outcome(request.sessionId,request.turnId);if((previous?.revision??0)!==request.expectedRevision)throw problem("Outcome revision changed; reload before recording it.");if(request.resolvesTurnId&&(request.outcome!=="accepted"||request.resolvesTurnId===request.turnId||this.outcome(request.sessionId,request.resolvesTurnId)?.outcome!=="failed"))throw problem("Acceptance must reference a failed turn in the same session.","invalid_input");if(this.#strings(request).some(text=>this.#options.hasSecrets(text)))throw problem("Outcome containing secrets is rejected.","invalid_input");const {expectedRevision:_expected,...fields}=request;const row=MemoryOutcome.parse({...fields,revision:request.expectedRevision+1,at:this.#now(),sourceDigest});this.#db.prepare("INSERT INTO memory_outcomes(repo,session,turn,revision,record) VALUES(?,?,?,?,?)").run(this.#options.repo,row.sessionId,row.turnId,row.revision,JSON.stringify(row));return row;}).immediate();}
 #supported(draft:MemoryDraft,repo=this.#options.repo):boolean{if(!draft.lesson)return true;const source=draft.lesson.source,outcome=this.outcome(source.sessionId,source.turnId,repo);if(outcome&&["rejected","reopened","reverted","failed"].includes(outcome.outcome))return false;if(draft.lesson.trigger==="correction")return true;const failure=source.failureTurnId?this.outcome(source.sessionId,source.failureTurnId,repo):null;return outcome?.outcome==="accepted"&&outcome.resolvesTurnId===source.failureTurnId&&outcome.revision===source.outcomeRevision&&outcome.sourceDigest===source.digest&&failure?.outcome==="failed"&&failure.turnId!==source.turnId;}
 #assertLesson(draft:MemoryDraft,repo=this.#options.repo){if(!this.#supported(draft,repo))throw problem("Lesson evidence requires a currently accepted verified fix after a failed turn.","invalid_input");for(const id of draft.lesson?.supersedes??[]){const old=this.#row(id);if(!old||old.draft.scope!==draft.scope||old.repo!==(draft.scope==="repo"?this.#options.repo:null))throw problem("A superseded entry must belong to the same scope.","invalid_input");}}
 claimLesson(session:string,turn:string,trigger:string,revision:number):boolean{return this.#db.prepare("INSERT OR IGNORE INTO lesson_triggers(repo,session,turn,trigger,revision) VALUES(?,?,?,?,?)").run(this.#options.repo,session,turn,trigger,revision).changes===1;}
 applied(session:string,turn:string,entries:readonly {id:string;digest:string}[]):void{this.#db.transaction(()=>{for(const entry of entries){const current=this.get(entry.id);if(current?.status!=="approved"||current.digest!==entry.digest||current.draft?.kind!=="lesson")continue;this.#db.prepare("INSERT OR IGNORE INTO lesson_applications(repo,id,digest,session,turn) VALUES(?,?,?,?,?)").run(this.#options.repo,entry.id,entry.digest,session,turn);}}).immediate();}
 recall(query:string):{entries:MemoryRecord[];text:string;bytes:number;limit:number;enabled:boolean}{
  const settings=this.settings();if(!settings.enabled)return {entries:[],text:"",bytes:0,limit:settings.byteBudget,enabled:false};
  const words=new Set(query.toLocaleLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu)??[]);
  const candidates=this.list().entries.filter((entry):entry is MemoryRecord&{draft:MemoryDraft}=>entry.status==="approved"&&entry.draft!==null).map(entry=>{const tokens=new Set([entry.draft.content,entry.draft.lesson?.applicability??"",entry.draft.lesson?.action??""].join("\n").toLocaleLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu)??[]);const overlap=[...words].filter(word=>tokens.has(word)).length;return {entry,score:overlap+entry.draft.strength,eligible:overlap>0||entry.draft.kind==="preference"};}).filter(item=>item.eligible).sort((a,b)=>b.score-a.score||a.entry.id.localeCompare(b.entry.id));
  let text="";const entries:MemoryRecord[]=[];
  for(const {entry} of candidates){if(entries.length>=settings.topK)break;const section=memoryEntryText(entry);
   if(Buffer.byteLength(text+section)>settings.byteBudget)continue;text+=section;entries.push(entry);
  }
  return {entries,text,bytes:Buffer.byteLength(text),limit:settings.byteBudget,enabled:true};
 }
}
