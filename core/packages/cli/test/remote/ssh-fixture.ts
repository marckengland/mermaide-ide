import {spawn,execFileSync,type ChildProcess} from 'node:child_process';
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';import {join} from 'node:path';import {createServer} from 'node:net';
export async function sshFixture(){
 const cache=join(homedir(),'.cache');mkdirSync(cache,{recursive:true});const root=realpathSync(mkdtempSync(join(cache,'mermaide-test-ssh-')));chmodSync(root,0o700);mkdirSync(join(root,'home'),{mode:0o700});
 const port=await new Promise<number>((resolve,reject)=>{const server=createServer();server.once('error',reject);server.listen(0,'127.0.0.1',()=>{const port=(server.address() as import('node:net').AddressInfo).port;server.close(()=>resolve(port));});});
 for(const key of ['host','client']){
  const privateKey=join(root,key);
  execFileSync('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-f',privateKey],{stdio:'ignore'});
  // The fixture directory is private during generation. Enforce the key mode
  // explicitly before either OpenSSH process reads the generated private key.
  chmodSync(privateKey,0o600);
 }
 writeFileSync(join(root,'authorized'),readFileSync(join(root,'client.pub')),{mode:0o600});writeFileSync(join(root,'known'),`[127.0.0.1]:${port} ${readFileSync(join(root,'host.pub'),'utf8')}`,{mode:0o600});
 writeFileSync(join(root,'sshd.conf'),`Port ${port}\nListenAddress 127.0.0.1\nHostKey ${root}/host\nPidFile ${root}/pid\nAuthorizedKeysFile ${root}/authorized\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nSetEnv HOME=${root}/home MERMAIDE_TEST=1 MERMAIDE_KEYCHAIN=memory\nStrictModes yes\nAllowUsers ${process.env.USER}\nLogLevel ERROR\n`,{mode:0o600});
 const config=join(root,'client.conf');writeFileSync(config,`Host fixture\n HostName 127.0.0.1\n Port ${port}\n User ${process.env.USER}\n IdentityFile ${root}/client\n IdentitiesOnly yes\n UserKnownHostsFile ${root}/known\n GlobalKnownHostsFile /dev/null\n`,{mode:0o600});
 const server=spawn('/usr/sbin/sshd',['-D','-e','-f',join(root,'sshd.conf')],{stdio:['ignore','ignore','pipe']});let errors='';server.stderr.on('data',chunk=>{errors+=chunk.toString();});
 try{for(let attempt=0;;attempt++){if(server.exitCode!==null)throw Error('Isolated sshd exited: '+errors);try{execFileSync('/usr/bin/ssh',['-F',config,'-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','fixture','true'],{stdio:'ignore'});break;}catch{if(attempt===30)throw Error('Isolated SSH authentication did not become ready.');await new Promise(resolve=>setTimeout(resolve,50));}}}catch(error){await stop(server);rmSync(root,{recursive:true,force:true});throw error;}
 return {root,config,server,close:async()=>{await stop(server);rmSync(root,{recursive:true,force:true});}};
}
export async function stop(child:ChildProcess){if(child.exitCode!==null||child.signalCode!==null)return;await new Promise<void>(resolve=>{const timer=setTimeout(()=>child.kill('SIGKILL'),2000);child.once('exit',()=>{clearTimeout(timer);resolve();});child.kill('SIGTERM');});}
