import {constants,closeSync,fstatSync,lstatSync,mkdirSync,openSync,readSync,realpathSync,renameSync,unlinkSync,writeFileSync} from "node:fs";
import {join,dirname} from "node:path";
import {randomBytes,createHash} from "node:crypto";
import {checkText,splitFrontMatter} from "@mermaide/config";
import {MemoryDraft,MemoryId,LessonDetails} from "@mermaide/protocol";
import {z} from "zod";
import {ensureWindowsPrivateDirectory,verifyWindowsPrivatePath,writeWindowsPrivateFile} from "../../../storage/src/windows-privacy.ts";
const MAX_BYTES=65536;
export const memoryDigest=(text:string)=>createHash("sha256").update(text).digest("hex");
export function memoryDirectory(base:string,child:string):string{
 if(process.platform==="win32"){ensureWindowsPrivateDirectory(base);const file=join(realpathSync(base),child);ensureWindowsPrivateDirectory(file);return file;}
 mkdirSync(base,{recursive:true,mode:0o700});const root=realpathSync(base),file=join(root,child);
 const verify=()=>{const stat=lstatSync(file);if(!stat.isDirectory()||stat.isSymbolicLink()||process.platform!=="win32"&&((stat.mode&0o077)!==0||stat.uid!==process.getuid?.()))throw Error("Memory directory is not private and owned.");};
 try{verify();}catch(error){if(typeof error!=="object"||error===null||!("code" in error)||error.code!=="ENOENT")throw error;try{mkdirSync(file,{mode:0o700});}catch(race){if(typeof race!=="object"||race===null||!("code" in race)||race.code!=="EEXIST")throw race;}verify();}
 return file;
}
export function readMemoryFile(file:string):string|null{
 let fd:number|undefined;
 try{
  if(realpathSync(dirname(file))!==dirname(file))throw Error("Linked memory directory refused.");
  if(process.platform==="win32"){verifyWindowsPrivatePath(dirname(file),true);verifyWindowsPrivatePath(file,false);}
  fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);const before=fstatSync(fd),named=lstatSync(file);
  if(!before.isFile()||before.nlink!==1||before.ino!==named.ino||before.dev!==named.dev||before.size>MAX_BYTES||process.platform!=="win32"&&((before.mode&0o077)!==0||before.uid!==process.getuid?.()))throw Error("Memory file is not private, owned and bounded.");
  const bytes=Buffer.alloc(MAX_BYTES+1),count=readSync(fd,bytes,0,bytes.length,0),after=fstatSync(fd),current=lstatSync(file);
  if(count>MAX_BYTES||after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs||current.ino!==before.ino||current.dev!==before.dev||realpathSync(dirname(file))!==dirname(file))throw Error("Memory file changed while reading.");
  return bytes.subarray(0,count).toString("utf8");
 }catch(error){if(typeof error==="object"&&error!==null&&"code" in error&&error.code==="ENOENT")return null;throw error;}finally{if(fd!==undefined)closeSync(fd);}
}
export function publishMemoryFile(file:string,text:string,expected:string|null){
 if(Buffer.byteLength(text)>MAX_BYTES)throw Error("Memory entry exceeds its byte bound.");
 const current=readMemoryFile(file);if(current!==null&&memoryDigest(current)===memoryDigest(text))return;
 if((current===null?null:memoryDigest(current))!==expected)throw Object.assign(Error("Memory source changed; reload before approving."),{kind:"conflict"});
 const temporary=file+"."+randomBytes(8).toString("hex")+".tmp";
 try{if(process.platform==="win32")writeWindowsPrivateFile(temporary,text);else writeFileSync(temporary,text,{flag:"wx",mode:0o600});const again=readMemoryFile(file);if((again===null?null:memoryDigest(again))!==expected)throw Object.assign(Error("Memory source changed before publication."),{kind:"conflict"});renameSync(temporary,file);}finally{try{unlinkSync(temporary);}catch{/* Renamed or never created. */}}
}
const Front=z.object({version:z.literal(1).optional(),id:MemoryId,scope:z.enum(["repo","global"]),repo:z.string().nullable(),kind:MemoryDraft.shape.kind,lesson:LessonDetails.optional(),evidence:MemoryDraft.shape.evidence,strength:MemoryDraft.shape.strength,updated:z.string().datetime()}).strict();
export function serializeMemory(id:string,repo:string|null,draft:MemoryDraft,updated:string):string{
 const {content,...metadata}=draft;return "---\n"+JSON.stringify({version:1,id,repo,...metadata,updated},null,2)+"\n---\n"+content+"\n";
}
export function parseMemory(text:string,id:string,repo:string|null,scope:MemoryDraft["scope"]):MemoryDraft{
 const checked=checkText(text,{schema:"memory",source:"front-matter",frontMatterRequired:true});if(!checked.ok)throw Error("Invalid memory front matter.");const front=Front.parse(checked.data);if(front.id!==id||front.repo!==repo||front.scope!==scope)throw Error("Memory identity or scope changed.");
 return MemoryDraft.parse({scope:front.scope,kind:front.kind,...(front.lesson?{lesson:front.lesson}:{}),evidence:front.evidence,strength:front.strength,content:splitFrontMatter(text).body});
}
