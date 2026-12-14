import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import { packagePath } from "./manifest.ts";
import { MAX_PACKAGE_BYTES } from "./tar.ts";
export interface PackageOutput { directory: string; name: string; dev: string; ino: string }
export function admitPackageOutput(file: string): PackageOutput { const directory = realpathSync(dirname(file)), info = lstatSync(directory, { bigint: true }); if (!info.isDirectory() || info.isSymbolicLink()) throw Error("Invalid output directory."); return { directory, name: packagePath(basename(file)), dev: String(info.dev), ino: String(info.ino) }; }
const WRITE = String.raw`
import fs from 'node:fs';let text='';for await(const chunk of process.stdin)text+=chunk;const input=JSON.parse(text),bytes=Buffer.from(input.body,'base64');
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino,dir=fs.openSync('.',fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);let fd,created;
const admitted=()=>{const stat=fs.fstatSync(dir,{bigint:true});if(String(stat.dev)!==input.dev||String(stat.ino)!==input.ino||fs.realpathSync('.')!==input.directory)throw Error('Output parent changed');};
try{admitted();if(bytes.length>input.limit||!input.name||input.name.includes('/')||input.name.includes('\\'))throw Error('Invalid output');
 fd=fs.openSync(input.name,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);created=fs.fstatSync(fd,{bigint:true});fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);admitted();const current=fs.lstatSync(input.name,{bigint:true});if(!same(current,created)||current.nlink!==1n)throw Error('Output changed');if(process.platform!=='win32')fs.fsyncSync(dir);
}catch{if(created){try{if(same(fs.lstatSync(input.name,{bigint:true}),created))fs.unlinkSync(input.name);}catch{}}process.stderr.write('Package output changed or could not be created safely.\n');process.exitCode=1;}
finally{if(fd!==undefined)fs.closeSync(fd);fs.closeSync(dir);}
`;
/** Create only relative to the admitted cwd inode. A parent swap never redirects a write. */
export function writePackageOutput(output: PackageOutput, bytes: Buffer): Promise<void> {
  if (bytes.length > MAX_PACKAGE_BYTES) return Promise.reject(Error("Package output size limit exceeded."));
  return new Promise((resolve, reject) => { const child = execFile(process.execPath, ["--input-type=module", "-e", WRITE], { cwd: output.directory, env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot ?? "" } : {}, encoding: "utf8", maxBuffer: 4096, timeout: 15000 }, error => error ? reject(Error("Package output changed or could not be created safely.")) : resolve()); child.stdin!.on("error", () => undefined); child.stdin!.end(JSON.stringify({ ...output, body: bytes.toString("base64"), limit: MAX_PACKAGE_BYTES })); });
}
