import { expect, it } from 'vitest';
import { ExtensionApiHost } from '../src/api/host.ts';
it('owns disposable registrations, isolates listeners, and revokes callbacks', async () => {
  const actions = new Map<string,()=>Promise<unknown>>();
  const host = new ExtensionApiHost({ call: async () => ({ok:true,value:{sessions:[]}}), action: (id, run) => { actions.set(id,run); return {dispose(){actions.delete(id);}}; }, reference: async () => {}, display: async () => {} });
  const registration = host.api.registerSlashCommand('sample.hello',{description:'Hello',run:async args=>'Hello '+args});
  expect(await host.command('sample.hello','world',null)).toBe('Hello world');
  expect(()=>host.api.registerSlashCommand('sample.hello',{description:'Duplicate',run:async()=>''})).toThrow(/registered/);
  let count=0;host.api.onSessionEvent(()=>{throw Error('extension error');});host.api.onSessionEvent(()=>{count++;});
  host.event({type:'session.created',sessionId:'ses_sample'});expect(count).toBe(1);
  registration.dispose();expect(await host.command('sample.hello','',null)).toBeUndefined();
  host.dispose();expect(()=>host.api.registerView('sample.view',{title:'View',render:async()=>''})).toThrow(/disposed/);
});
it('adds commands and board cards without granting native worktree actions',async()=>{
 const host=new ExtensionApiHost({call:async()=>({ok:true,value:{sessions:[]}}),action:()=>({dispose(){}}),reference:async()=>{},display:async()=>{}});
 host.api.registerSlashCommand('sample.hello',{description:'Hello',run:async()=>''});
 expect(await host.enrich('listCommands',{commands:[]})).toMatchObject({commands:[{name:'sample.hello',source:'extension:sample.hello'}]});
 const source=host.api.registerBoardSource('sample.board',{label:'Sample',items:async()=>[{id:'one',title:'Read-only external task',status:'queued'}]});
 const baseline={epoch:'00000000-0000-4000-8000-000000000001',revision:1,cards:[],candidates:[],problem:null};
 expect(await host.enrich('getBoard',baseline)).toMatchObject({cards:[{source:{kind:'external',name:'Sample'},task:'Read-only external task',canOpen:false,canStop:false,canReview:false,canMerge:false,cost:{usd:null,complete:false}}]});
 source.dispose();expect(await host.enrich('getBoard',baseline)).toEqual(baseline);
 host.dispose();
});
it('keeps a new registration when an old disposable is called twice',async()=>{
 const host=new ExtensionApiHost({call:async()=>({ok:true,value:{}}),action:()=>({dispose(){}}),reference:async()=>{},display:async()=>{}}),command={description:'Sample',run:async()=>'alive'};
 const old=host.api.registerSlashCommand('sample.hello',command);old.dispose();host.api.registerSlashCommand('sample.hello',command);old.dispose();
 expect(await host.command('sample.hello','',null)).toBe('alive');host.dispose();
});
it('aborts a disposed view and prevents late display',async()=>{
 const actions=new Map<string,()=>Promise<unknown>>(),shown:string[]=[];
 let finish!:(value:string)=>void,signal:AbortSignal|undefined;
 const host=new ExtensionApiHost({call:async()=>({ok:true,value:{}}),action:(id,run)=>{actions.set(id,run);return{dispose(){actions.delete(id);}};},reference:async()=>{},display:async(_title,text)=>{shown.push(text);}});
 const registration=host.api.registerView('sample.view',{title:'View',render:async current=>{signal=current;return new Promise(resolve=>{finish=resolve;});}});
 const pending=actions.get('mermaide.api.view.sample.view')!();const rejected=expect(pending).rejects.toThrow();registration.dispose();expect(signal?.aborted).toBe(true);finish('late');await rejected;expect(shown).toEqual([]);host.dispose();
});
it('preserves native cards when a board source returns invalid runtime data',async()=>{
 const host=new ExtensionApiHost({call:async()=>({ok:true,value:{}}),action:()=>({dispose(){}}),reference:async()=>{},display:async()=>{}});
 host.api.registerBoardSource('sample.invalid',{label:'Invalid source',items:async()=>[{id:'one',title:'Wrong status',status:'todo' as 'queued'}]});
 const snapshot={epoch:'00000000-0000-4000-8000-000000000001',revision:1,cards:[],candidates:[],problem:null};
 expect(await host.enrich('getBoard',snapshot)).toMatchObject({cards:[],problem:null,extensionProblems:[expect.stringContaining('sample.invalid')]});host.dispose();
});
it('keeps native card capacity and displays long external titles safely',async()=>{
 const host=new ExtensionApiHost({call:async()=>({ok:true,value:{}}),action:()=>({dispose(){}}),reference:async()=>{},display:async()=>{}});
 host.api.registerBoardSource('sample.tasks',{label:'Sample',items:async()=>[{id:'one',title:'a'.repeat(101),status:'queued'}]});
 const base={epoch:'00000000-0000-4000-8000-000000000001',revision:1,cards:[],candidates:[],problem:null};
 const first=await host.enrich('getBoard',base) as {cards:{id:string;task:string;reason:string}[]};
 expect(first.cards[0]!.task).toHaveLength(100);expect(first.cards[0]!.reason).toHaveLength(101);
 const native=Array.from({length:1000},(_,index)=>({...first.cards[0]!,id:'bd_'+index.toString(16).padStart(32,'0'),source:{kind:'mermaide',name:'Native'}}));
 const full=await host.enrich('getBoard',{...base,cards:native}) as {cards:unknown[];problem:null;extensionProblems:string[]};
 expect(full.cards).toEqual(native);expect(full.problem).toBeNull();expect(full.extensionProblems[0]).toContain('capacity');host.dispose();
});
it('aborts an in-flight composer command when its registration is disposed',async()=>{
 let finish!:(text:string)=>void,signal:AbortSignal|undefined;
 const host=new ExtensionApiHost({call:async()=>({ok:true,value:{}}),action:()=>({dispose(){}}),reference:async()=>{},display:async()=>{}});
 const registration=host.api.registerSlashCommand('sample.pending',{description:'Pending',run:async(_args,current)=>{signal=current.signal;return new Promise(resolve=>{finish=resolve;});}});
 const pending=host.command('sample.pending','',null),rejected=expect(pending).rejects.toThrow();registration.dispose();finish('late');await rejected;expect(signal?.aborted).toBe(true);host.dispose();
});
it('rejects invalid contribution metadata before it can poison shared menus',async()=>{
 const host=new ExtensionApiHost({call:async()=>({ok:true,value:{}}),action:()=>({dispose(){}}),reference:async()=>{},display:async()=>{}});
 expect(()=>host.api.registerSlashCommand('sample.bad',{description:'',run:async()=>''})).toThrow(/description/i);
 expect(()=>host.api.registerBoardSource('sample.bad',{label:'x'.repeat(201),items:async()=>[]})).toThrow(/label/i);
 expect(()=>host.api.registerView('sample.bad',{title:'',render:async()=>''})).toThrow(/title/i);
 expect(await host.enrich('listCommands',{commands:[]})).toEqual({commands:[]});host.dispose();
});
it('contains asynchronous session listener failures',async()=>{
 const host=new ExtensionApiHost({call:async()=>({ok:true,value:{}}),action:()=>({dispose(){}}),reference:async()=>{},display:async()=>{}});let count=0;
 host.api.onSessionEvent(async()=>{throw Error('async extension failure');});host.api.onSessionEvent(()=>{count++;});host.event({type:'session.created',sessionId:'ses_fixture'});await Promise.resolve();expect(count).toBe(1);host.dispose();
});
