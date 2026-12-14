import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { packageGlob } from "./glob.ts";
import { canonical } from "./signatures.ts";
import { validateManifest, packagePath, privatePackagePath, type PackageManifest } from "./manifest.ts";
import { MAX_EXPANDED_BYTES, MAX_FILE_BYTES, MAX_FILES, type PackageFile } from "./tar.ts";

// The child pins its cwd inode before reading. Relative basename opens remain anchored if an
// ancestor is renamed; directory transitions and each open are checked against captured identities.
// It executes only this fixed collector, never package scripts or imports.
const COLLECT = String.raw`
import fs from 'node:fs'; import path from 'node:path';
let input='';for await(const chunk of process.stdin)input+=chunk;
const cfg=JSON.parse(input),same=(a,b)=>a.dev===b.dev&&a.ino===b.ino,root=fs.statSync('.', {bigint:true});
const fail=message=>{throw Error(message)};
if(String(root.dev)!==cfg.dev||String(root.ino)!==cfg.ino||fs.realpathSync('.')!==cfg.root)fail('Package source changed');
const files=[],names=new Set();let total=0,visited=0;
const budget={remaining:10000000},literal=new Set(cfg.patterns.filter(pattern=>!/[?*]/.test(pattern))),globs=cfg.patterns.filter(pattern=>/[?*]/.test(pattern));
const selected=name=>literal.has(name)||globs.some(pattern=>packageGlob(name,pattern,budget));
const wanted=name=>cfg.patterns.some(pattern=>{if(!/[?*\[\]{}]/.test(pattern))return pattern.startsWith(name+'/');const fixed=pattern.split(/[?*\[\]{}]/)[0],base=fixed.slice(0,fixed.lastIndexOf('/'));return !base||pattern.startsWith(name+'/')||name===base||name.startsWith(base+'/');});
const privatePath=name=>name.split('/').some(part=>/^(?:\.env(?:\..*)?|\.git|\.hg|\.svn|\.mermaide|\.kiro|\.superpowers|node_modules|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ecdsa|ed25519)|.*\.(?:pem|key|p12|pfx|keystore))$/i.test(part));
function walk(relative){
 const expected=relative?path.join(cfg.root,relative):cfg.root;
 if(fs.realpathSync('.')!==expected)fail('Package source directory changed');
 for(const name of fs.readdirSync('.').sort()){
  if(++visited>10000)fail('Package traversal bound exceeded');
  const member=relative?relative+'/'+name:name;
  if(privatePath(member)){if(selected(member))fail('Selected private package path');continue;}
  const before=fs.lstatSync(name,{bigint:true});
  if(before.isDirectory()){
   if(!wanted(member))continue;
   process.chdir(name);if(!same(fs.statSync('.',{bigint:true}),before)||fs.realpathSync('.')!==path.join(cfg.root,member))fail('Package source directory changed');
   walk(member);process.chdir('..');if(fs.realpathSync('.')!==expected)fail('Package parent changed');continue;
  }
  if(!selected(member))continue;
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.size>BigInt(cfg.fileLimit))fail('Package file type or size limit refused');
  const folded=member.normalize('NFC').toLowerCase();if(names.has(folded)||member!==member.normalize('NFC'))fail('Package path collision');names.add(folded);
  const fd=fs.openSync(name,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
   const opened=fs.fstatSync(fd,{bigint:true});if(!same(opened,before)||!opened.isFile()||opened.nlink!==1n||opened.size>BigInt(cfg.fileLimit)||BigInt(total)+opened.size>BigInt(cfg.totalLimit)||files.length>=cfg.entries)fail('Package file changed');
   const bytes=Buffer.alloc(Number(opened.size));let offset=0;while(offset<bytes.length){const count=fs.readSync(fd,bytes,offset,bytes.length-offset,offset);if(!count)fail('Package file changed');offset+=count;}
   const after=fs.fstatSync(fd,{bigint:true}),current=fs.lstatSync(name,{bigint:true});
   if(!same(current,opened)||!same(after,opened)||after.size!==opened.size||after.mtimeNs!==opened.mtimeNs||after.ctimeNs!==opened.ctimeNs||fs.realpathSync('.')!==expected)fail('Package source changed while reading');
   total+=bytes.length;if(total>cfg.totalLimit||files.length>=cfg.entries)fail('Package capture bound exceeded');
   if(/-----BEGIN (?:[A-Z ]+)?PRIVATE KEY-----/.test(bytes.toString('utf8')))fail('Private key content refused');
   files.push({path:member,body:bytes.toString('base64'),executable:Boolean(opened.mode&0o111n)});
  }finally{fs.closeSync(fd);}
 }
}
try{walk('');process.stdout.write(JSON.stringify(files));}catch{process.stderr.write('Package source refused: private or changed path, invalid file, or capture bound exceeded.\n');process.exitCode=1;}
`;
function collect(root: string, patterns: string[], info: { dev: bigint; ino: bigint }): Promise<PackageFile[]> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ["--input-type=module", "-e", "const packageGlob="+packageGlob.toString()+";\n"+COLLECT], { cwd: root, env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot ?? "" } : {}, encoding: "utf8", maxBuffer: 96 * 1024 * 1024, timeout: 15000 }, (error, stdout) => { if (error) { reject(Error("Package source refused: private or changed path, invalid file, or capture bound exceeded.")); return; } try { const value = JSON.parse(stdout) as { path: string; body: string; executable: boolean }[]; resolve(value.map(file => ({ path: packagePath(file.path), bytes: Buffer.from(file.body, "base64"), executable: file.executable }))); } catch { reject(Error("Package capture returned invalid metadata.")); } });
    child.stdin!.on("error", () => undefined); child.stdin!.end(JSON.stringify({ root, dev: String(info.dev), ino: String(info.ino), patterns, fileLimit: MAX_FILE_BYTES, totalLimit: MAX_EXPANDED_BYTES, entries: MAX_FILES }));
  });
}
export function validatePackageFiles(files: readonly PackageFile[], manifest: PackageManifest): void {
  const paths = files.map(file => file.path),budget={remaining:10000000};
  if(files.some(file=>privatePackagePath(file.path)||/-----BEGIN (?:[A-Z ]+)?PRIVATE KEY-----/.test(file.bytes.toString("utf8"))))throw Error("Private package paths or key material are forbidden.");
  if (!manifest.files?.length) throw Error("Declare an explicit files allowlist before packing.");
  if (!paths.some(path => /^LICENSE(?:\.[A-Za-z0-9_-]+)?$/.test(path))) throw Error("Package license content is missing from the files allowlist.");
  const literal=new Set(manifest.files.filter(pattern=>!/[?*]/.test(pattern))),globs=manifest.files.filter(pattern=>/[?*]/.test(pattern));
  if (paths.some(path => path !== "mermaide-package.json" && !literal.has(path)&&!globs.some(pattern => packageGlob(path, pattern,budget)))) throw Error("Package contains files outside its declared allowlist.");
  if (manifest.main && !paths.includes(manifest.main)) throw Error("Package entry point is missing from the files allowlist.");
  for (const patterns of Object.values(manifest.contributes ?? {})) for (const pattern of typeof patterns === "string" ? [patterns] : patterns) {
    if (!paths.some(path => { const parts = path.split("/"); return parts.some((_, index) => packageGlob(parts.slice(0, index + 1).join("/"), pattern,budget)); })) throw Error("A declared contribution has no captured contents.");
  }
}
export async function collectPackage(directory: string, options: { afterManifest?: () => void } = {}): Promise<PackageFile[]> {
  const root = realpathSync(directory), identity=lstatSync(root,{bigint:true}), first = (await collect(root, ["mermaide-package.json"],identity))[0]; if (!first || first.bytes.length > 65536) throw Error("Package manifest is missing or oversized.");
  const manifest = validateManifest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(first.bytes))); if (!manifest.files?.length) throw Error("Declare an explicit files allowlist before packing.");
  options.afterManifest?.();
  const files = await collect(root, ["mermaide-package.json", ...manifest.files],identity), current = files.find(file => file.path === "mermaide-package.json"); if (!current || !current.bytes.equals(first.bytes)) throw Error("Package manifest changed during capture.");
  validatePackageFiles(files, manifest); current.bytes = Buffer.from(canonical(manifest)); current.executable = false; return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
