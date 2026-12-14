#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdtempSync, cpSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';
import { createRequire } from 'node:module';
const root=join(dirname(fileURLToPath(import.meta.url)),'..');
export function contract(text){
  const source=ts.createSourceFile('index.d.ts',text,ts.ScriptTarget.Latest,true);
  const result={};
  for(const node of source.statements){
    if(!node.modifiers?.some(value=>value.kind===ts.SyntaxKind.ExportKeyword)&&!ts.isExportDeclaration(node))continue;
    const name=node.name?.text??(ts.isVariableStatement(node)?node.declarationList.declarations[0]?.name.getText(source):node.getText(source));
    if(name==='version')continue;
    result[name]=node.getText(source).replace(/\s+/g,' ').trim();
  }
  return result;
}
export function verifyRelease(previous,current){
  const parse=value=>{if(!/^\d+\.\d+\.\d+$/.test(value))throw Error('Use a stable semver version.');return value.split('.').map(Number);};
  const before=parse(previous.version),after=parse(current.version);
  if(after.some((value,index)=>value<before[index]&&after.slice(0,index).every((part,i)=>part===before[i])))throw Error('Release versions must increase.');
  for(const[name,signature]of Object.entries(previous.contract)){
    if(current.contract[name]===signature)continue;
    if(after[0]<=before[0])throw Error(`Breaking API change requires a new major: ${name}`);
    const deprecated=previous.deprecations?.[name];
    if(!deprecated||parse(deprecated.since)[0]!==before[0]||parse(deprecated.since)[1]>before[1]||before[1]<1)throw Error(`Missing earlier minor deprecation warning: ${name}`);
  }
  if(previous.version===current.version&&JSON.stringify(previous.contract)!==JSON.stringify(current.contract))throw Error('API changes require a new version.');
}
export function main(){
  const current=[];
  for(const name of ['extension-api','plugin-api']){
    execFileSync(process.execPath,[join(root,'node_modules/typescript/bin/tsc'),'-p',join(root,'core/packages',name,'tsconfig.build.json')],{stdio:'inherit'});
    const folder=join(root,'core/packages',name),manifest=JSON.parse(readFileSync(join(folder,'package.json'),'utf8'));
    const api=createRequire(import.meta.url)(join(folder,'dist/index.js'));
    if(api.version!==manifest.version||(api.extensionApi??api.pluginApi)!==manifest.version.split('.')[0])throw Error('SDK manifest and runtime versions differ.');
    current.push({name:manifest.name,version:manifest.version,contract:contract(readFileSync(join(folder,'dist/index.d.ts'),'utf8')),deprecations:{}});
  }
  const record=join(root,'samples/api-releases.json');
  if(process.argv.includes('--record')){writeFileSync(record,JSON.stringify(current,null,2)+'\n');return;}
  const previous=JSON.parse(readFileSync(record,'utf8'));
  for(const item of current)verifyRelease(previous.find(value=>value.name===item.name),item);
  const temporary=mkdtempSync(join(tmpdir(),'mermaide-sdk-consumers-'));
  try{
    const tarballs=current.map(item=>{
      const folder=join(root,'core/packages',item.name.split('/')[1]);
      const packed=JSON.parse(execFileSync('npm',['pack','--json','--ignore-scripts','--pack-destination',temporary],{cwd:folder,encoding:'utf8'}));
      return join(temporary,packed[0].filename);
    });
    writeFileSync(join(temporary,'package.json'),JSON.stringify({private:true,type:'module'}));
    execFileSync('npm',['install','--offline','--ignore-scripts','--no-audit','--no-fund','--package-lock=false',...tarballs],{cwd:temporary,stdio:'pipe'});
    execFileSync(process.execPath,['--input-type=commonjs','-e',"if(require('@mermaide/extension-api').extensionApi!=='1'||require('@mermaide/plugin-api').pluginApi!=='1')throw Error('CommonJS SDK load failed');"],{cwd:temporary,stdio:'inherit'});
    for(const name of ['extension-api','plugin-api']){const folder=join(temporary,name);mkdirSync(folder);cpSync(join(root,'samples',name,'index.ts'),join(folder,'index.ts'));}
    execFileSync(process.execPath,[join(root,'node_modules/typescript/bin/tsc'),'--strict','--skipLibCheck','--target','ES2024','--module','NodeNext','--moduleResolution','NodeNext','--outDir',join(temporary,'built'),join(temporary,'extension-api/index.ts'),join(temporary,'plugin-api/index.ts')],{cwd:temporary,stdio:'inherit'});
    execFileSync(process.execPath,['--input-type=module','-e',`const plugin=(await import('./built/plugin-api/index.js')).default;if(plugin.contributions.length!==6)throw Error('Missing SDK contributions');const tool=plugin.contributions[0];if((await tool.run({},{})).output!=='Hello from the SDK')throw Error('SDK execution failed');`],{cwd:temporary,stdio:'inherit'});
    console.log('SDK compatibility: both packed packages compile and run outside the workspace.');
  }finally{rmSync(temporary,{recursive:true,force:true});}
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1])main();
