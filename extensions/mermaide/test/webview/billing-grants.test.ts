import { expect,it } from 'vitest';
import { WebviewRelay } from '../../src/bridge/relay.ts';
it('keeps billing credentials behind the Usage-specific native grant and refuses direct secret access',async()=>{
 const commands:string[]=[],calls:string[]=[],messages:unknown[]=[],port={postMessage:(value:unknown)=>{messages.push(value);return true;}},relay=new WebviewRelay({command:command=>{commands.push(command);},call:async route=>{calls.push(route);return{ok:true,value:{}};}});
 let detach=relay.attach(port,{routes:new Set(['getBillingConfiguration'])});relay.receive(port,{type:'command.run',command:'mermaide.billing.storeCredential'});relay.receive(port,{type:'core.call',id:'one',route:'putSecret',request:{params:{name:'billing:test'},body:{value:'must-not-send'}}});await Promise.resolve();expect(commands).toEqual([]);expect(calls).toEqual([]);expect(messages).toMatchObject([{type:'result',result:{ok:false,error:{status:403}}}]);detach();detach=relay.attach(port,{billing:true});relay.receive(port,{type:'command.run',command:'mermaide.billing.storeCredential'});expect(commands).toEqual(['mermaide.billing.storeCredential']);detach();
});
