import {randomUUID} from "node:crypto";
import {constants,closeSync,fsyncSync,lstatSync,mkdirSync,openSync,realpathSync,renameSync,unlinkSync,writeFileSync}from"node:fs";
import {join,dirname,resolve}from"node:path";
import {z}from"zod";
import {CrewSettings,PutCrewSettings}from"@mermaide/protocol";
import{privateEntry,readPrivate}from"../daemon/service.ts";
import{crewOrigin}from"./client.ts";
const Receipt=z.object({id:z.uuid(),fingerprint:z.string().regex(/^[a-f0-9]{64}$/),connection:z.string().regex(/^[a-f0-9]{64}$/),state:z.enum(["sending","accepted","uncertain"]),slot:z.string().max(200).nullable()}).strict();
export type CrewStoredReceipt=z.infer<typeof Receipt>;
const absent=(error:unknown)=>(error as NodeJS.ErrnoException).code==="ENOENT";
export class CrewStore {
 readonly directory:string;readonly file:string;
 constructor(dataDir:string,workspace:string){if(!/^[a-f0-9]{32}$/.test(workspace))throw Error("Invalid Crew workspace identity.");this.directory=join(dataDir,"crew",workspace);this.file=join(this.directory,"settings.json");}
 #directory(create:boolean){for(const path of [dirname(this.directory),this.directory]){if(create)mkdirSync(path,{recursive:true,mode:0o700});privateEntry(path,true);if(realpathSync(path)!==resolve(path))throw Error("Crew state path is unsafe.");}}
 #read(file:string):unknown|undefined{try{this.#directory(false);if(dirname(file)!==this.directory){privateEntry(dirname(file),true);if(realpathSync(dirname(file))!==dirname(file))throw Error("Crew receipt directory is linked.");}if(lstatSync(file).nlink!==1)throw Error("Crew state cannot be linked.");return JSON.parse(readPrivate(file));}catch(error){if(absent(error))return undefined;throw Error("Crew metadata is unavailable or unsafe.");}}
 #write(file:string,value:unknown){this.#directory(true);if(dirname(file)!==this.directory){mkdirSync(dirname(file),{mode:0o700,recursive:true});privateEntry(dirname(file),true);if(realpathSync(dirname(file))!==dirname(file))throw Error("Crew receipt path is unsafe.");}try{privateEntry(file,false);if(lstatSync(file).nlink!==1)throw Error("Crew state cannot be linked.");}catch(error){if(!absent(error))throw error;}
  const temporary=file+"."+randomUUID()+".tmp",body=JSON.stringify(value)+"\n";if(Buffer.byteLength(body)>60_000)throw Error("Crew metadata exceeds its limit.");try{writeFileSync(temporary,body,{flag:"wx",mode:0o600,flush:true});this.#directory(false);renameSync(temporary,file);if(process.platform!=="win32"){const fd=openSync(dirname(file),constants.O_RDONLY|constants.O_NOFOLLOW);try{fsyncSync(fd);}finally{closeSync(fd);}}}finally{try{unlinkSync(temporary);}catch(error){if(!absent(error))throw error;}}
 }
 settings():CrewSettings{const value=this.#read(this.file);return value===undefined?{revision:0,enabled:false,baseURL:"http://localhost:5476",credentialRef:null}:CrewSettings.parse(value);}
 configure(input:PutCrewSettings):CrewSettings{const parsed=PutCrewSettings.parse(input),current=this.settings();if(parsed.revision!==current.revision)throw Error("Crew settings changed; reload before saving.");const origin=crewOrigin(parsed.baseURL);if(origin!==current.baseURL&&parsed.credentialRef&&parsed.credentialRef===current.credentialRef)throw Error("A different Crew origin requires a new credential reference.");const {disclose,...fields}=parsed;const next=CrewSettings.parse({...fields,baseURL:origin,revision:current.revision+1});this.#write(this.file,next);return next;}
 receipt(id:string):CrewStoredReceipt|undefined{z.uuid().parse(id);const value=this.#read(join(this.directory,"receipts",id+".json"));return value===undefined?undefined:Receipt.parse(value);}
 saveReceipt(input:CrewStoredReceipt){const value=Receipt.parse(input);this.#write(join(this.directory,"receipts",value.id+".json"),value);}
}
