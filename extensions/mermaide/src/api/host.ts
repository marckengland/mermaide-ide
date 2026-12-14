import { version, extensionApi } from "@mermaide/extension-api";
import { createHash } from 'node:crypto';
import type { BoardSource, ChatReferenceProvider, Disposable, MermaideApi, SessionEvent, SlashCommand, View } from '@mermaide/extension-api';
import { BoardCard, BoardSnapshot, CommandList, SessionList, SpecList, UsageReport } from '@mermaide/protocol';
import type { CoreCall } from '../chat/store.ts';
function once(run:()=>void):Disposable { let disposed=false;return{dispose(){if(disposed)return;disposed=true;run();}}; }
function label(value:unknown,name:string,max:number):asserts value is string {
  if(typeof value!=='string'||!value.trim()||value.length>max)throw Error(`Invalid extension ${name}.`);
}
interface Registration extends Disposable { readonly signal:AbortSignal; }
interface Ports {
  readonly call:CoreCall;
  readonly changed?:()=>void;
  readonly action:(id:string,run:()=>Promise<unknown>)=>Disposable;
  readonly reference:(id:string,provider:ChatReferenceProvider,signal:AbortSignal)=>Promise<void>;
  readonly display:(title:string,text:string)=>Promise<void>;
}
export class ExtensionApiHost implements Disposable {
  readonly api:MermaideApi;
  readonly #ports:Ports;
  readonly #boards=new Map<string,{source:BoardSource;registration:Registration}>();
  readonly #commands=new Map<string,{command:SlashCommand;registration:Registration}>();
  readonly #listeners=new Set<(event:SessionEvent)=>void>();
  readonly #keys=new Set<string>();
  readonly #registrations=new Set<Registration>();
  #closed=false;
  #scheduled=false;
  constructor(ports:Ports) {
    this.#ports=ports;
    const read=async(route:Parameters<CoreCall>[0],query?:Record<string,unknown>)=>{
      if(this.#closed)throw Error('Extension API disposed.');
      const result=await ports.call(route,query?{query}:{});
      if(!result.ok)throw Error(result.error.message);
      if(this.#closed)throw Error('Extension API disposed.');
      return result.value;
    };
    this.api=Object.freeze({version,extensionApi,
      registerChatReference:(id:string,provider:ChatReferenceProvider)=>{label(provider.label,'label',200);if(typeof provider.resolve!=='function')throw Error('A reference resolver is required.');const entry={label:provider.label,resolve:provider.resolve.bind(provider)};return this.#register('reference',id,signal=>ports.reference(id,entry,signal));},
      registerSlashCommand:(id:string,command:SlashCommand)=>{
        label(command.description,'description',2000);if(typeof command.run!=='function')throw Error('A command callback is required.');command={description:command.description,run:command.run.bind(command)};
        const registration=this.#register('command',id,async signal=>{const text=await command.run('',{sessionId:null,signal});signal.throwIfAborted();await this.#display('/'+id,text);});
        const entry={command,registration};this.#commands.set(id,entry);
        return once(()=>{if(this.#commands.get(id)===entry)this.#commands.delete(id);registration.dispose();});
      },
      registerBoardSource:(id:string,source:BoardSource)=>{
        label(source.label,'label',200);if(typeof source.items!=='function')throw Error('A board callback is required.');source={label:source.label,items:source.items.bind(source)};
        const registration=this.#register('board',id,async signal=>{
          const items=await source.items(signal);signal.throwIfAborted();
          if(!Array.isArray(items)||items.length>1000)throw Error('Board source item limit.');
          await this.#display(source.label,items.map(item=>`${item.id}: ${item.title} [${item.status}]`).join('\n'));
        });
        const entry={source,registration};this.#boards.set(id,entry);
        return once(()=>{if(this.#boards.get(id)===entry)this.#boards.delete(id);registration.dispose();});
      },
      registerView:(id:string,view:View)=>{label(view.title,'title',200);if(typeof view.render!=='function')throw Error('A view callback is required.');const title=view.title,render=view.render.bind(view);return this.#register('view',id,async signal=>{const text=await render(signal);signal.throwIfAborted();await this.#display(title,text);});},
      onSessionEvent:(listener:(event:SessionEvent)=>void)=>{if(typeof listener!=='function')throw Error('A session listener is required.');if(this.#closed)throw Error('Extension API disposed.');const callback=(event:SessionEvent)=>listener(event);this.#listeners.add(callback);return once(()=>{this.#listeners.delete(callback);});},
      sessions:Object.freeze({list:async()=>SessionList.parse(await read('listSessions')).sessions.map(({id,title})=>({id,title}))}),
      specs:Object.freeze({list:async()=>SpecList.parse(await read('listSpecs')).specs.map(({id})=>({id,name:id}))}),
      usage:Object.freeze({read:async()=>{
        const report=UsageReport.parse(await read('getUsage',{group:'model'}));
        const incomplete=report.truncated||report.rows.some(row=>row.incompleteCalls>0||row.unpricedCalls>0);
        return{inputTokens:incomplete?null:report.rows.reduce((n,row)=>n+row.tokens.input+row.tokens.cacheRead+row.tokens.cacheWrite5m+row.tokens.cacheWrite1h,0),outputTokens:incomplete?null:report.rows.reduce((n,row)=>n+row.tokens.output,0),costUsd:incomplete?null:report.rows.reduce((n,row)=>n+row.costUsd.total,0),incomplete};
      }}),
    });
  }
  #changed():void {
    if(this.#scheduled)return;this.#scheduled=true;
    queueMicrotask(()=>{this.#scheduled=false;this.#ports.changed?.();});
  }
  async #display(title:string,text:string):Promise<void> {
    if(typeof text!=='string'||text.length>100000)throw Error('Extension output limit.');
    await this.#ports.display(title,text);
  }
  #register(kind:string,id:string,run:(signal:AbortSignal)=>Promise<unknown>):Registration {
    if(this.#closed)throw Error('Extension API disposed.');
    if(!/^[a-z][a-z0-9-]*\.[a-z][a-z0-9.-]*$/.test(id)||id.length>100)throw Error('Use an extension-qualified registration ID.');
    const key=`mermaide.api.${kind}.${id}`;
    if(this.#keys.has(key))throw Error('Contribution already registered.');
    const controller=new AbortController();
    const action=this.#ports.action(key,async()=>{controller.signal.throwIfAborted();const value=await run(controller.signal);controller.signal.throwIfAborted();return value;});
    const registration={signal:controller.signal,dispose:()=>{
      if(controller.signal.aborted)return;
      controller.abort();action.dispose();this.#keys.delete(key);this.#registrations.delete(registration);this.#changed();
    }};
    this.#keys.add(key);this.#registrations.add(registration);this.#changed();return registration;
  }
  async command(id:string,args:string,sessionId:string|null):Promise<string|undefined> {
    const entry=this.#commands.get(id);if(!entry)return undefined;
    const text=await entry.command.run(args,{sessionId,signal:entry.registration.signal});
    entry.registration.signal.throwIfAborted();
    if(this.#closed||this.#commands.get(id)!==entry)throw Error('Extension command disposed.');
    if(typeof text!=='string'||text.length>100000)throw Error('Extension command output limit.');
    return text;
  }
  entries():readonly string[]{return[...this.#keys];}
  async enrich(route:string,value:unknown):Promise<unknown> {
    if(this.#closed)throw Error('Extension API disposed.');
    if(route==='listCommands') {
      const list=CommandList.parse(value);
      return CommandList.parse({...list,commands:[...list.commands,...[...this.#commands].map(([name,{command}])=>({name,description:command.description,source:'extension:'+name,usage:'/'+name,requiresSession:false}))]});
    }
    if(route!=='getBoard')return value;
    const snapshot=BoardSnapshot.parse(value),cards=[...snapshot.cards],problems:string[]=[];
    for(const[id,entry]of this.#boards) {
      try {
        const items=await entry.source.items(entry.registration.signal);
        entry.registration.signal.throwIfAborted();
        if(this.#closed||this.#boards.get(id)!==entry)continue;
        if(!Array.isArray(items)||items.length>1000)throw Error('Board source item limit.');
        const ids=new Set<string>();
        const incoming=items.map(item=>{
          if(typeof item.id!=='string'||!item.id||ids.has(item.id)||typeof item.title!=='string'||!item.title||!['queued','working','waiting','review','done'].includes(item.status))throw Error('Invalid board item.');
          ids.add(item.id);
          return BoardCard.parse({id:'bd_'+createHash('sha256').update(id+'\0'+item.id).digest('hex').slice(0,32),source:{kind:'external',name:entry.source.label},column:item.status,spec:id,root:null,task:item.title.length>100?item.title.slice(0,99)+'…':item.title,worktreeId:null,branch:null,model:null,cost:{usd:null,complete:false},elapsedMs:0,activity:{kind:'idle',operation:null,silentMs:0,stalled:false,episode:0},reason:item.title.length>100?item.title.slice(0,1000):null,executionKey:null,canOpen:false,canReview:false,canMerge:false,canStop:false});
        });
        const remaining=Math.max(0,1000-cards.length);
        if(incoming.length>remaining)problems.push(`${id}: some extension items exceed the board capacity.`);
        cards.push(...incoming.slice(0,remaining));
      } catch { if(!this.#closed&&this.#boards.get(id)===entry)problems.push(`${id}: extension source unavailable.`); }
    }
    if(this.#closed)throw Error('Extension API disposed.');
    return BoardSnapshot.parse({...snapshot,cards,...(problems.length?{extensionProblems:problems}:{})});
  }
  event(event:SessionEvent):void {
    if(this.#closed)return;
    for(const listener of this.#listeners){try{void Promise.resolve(listener(Object.freeze({...event}))).catch(()=>{});}catch{/* Isolate client failures. */}}
  }
  dispose():void {
    this.#closed=true;for(const entry of [...this.#registrations])entry.dispose();
    this.#commands.clear();this.#boards.clear();this.#listeners.clear();
  }
}
