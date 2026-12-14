import type { ToolContext } from '@mermaide/engine';
import type { HookEvent } from '@mermaide/hooks';
import { wrapUntrusted } from '@mermaide/policy';
import type { PluginContribution } from './runtime.ts';
type Handler=Pick<PluginContribution,'kind'|'name'|'trigger'|'run'|'busy'|'activeCall'>;
function clean(value:unknown,redact:(text:string)=>string,depth=0):unknown {
  if(depth>32)throw Error('Plugin hook input depth limit.');
  if(typeof value==='string')return redact(value);
  if(Array.isArray(value))return value.map(item=>clean(item,redact,depth+1));
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[redact(key),clean(item,redact,depth+1)]));
  return value;
}
export async function pluginHooks(input:{items:readonly Handler[];event:HookEvent;context:ToolContext;redact:(text:string)=>string}):Promise<{context:string[];denied:string|null}>{
  const context:string[]=[];let denied:string|null=null;
  for(const item of input.items){
    if(item.kind!=='hook'||item.trigger!==input.event.trigger)continue;
    const active=item.activeCall();
    // Only a broker callback from this exact invocation is recursive.
    if(active&&active.sessionId===input.event.sessionId&&active.turnId===input.event.turnId&&active.callId===input.event.toolCallId)continue;
    if(item.busy()){denied='Plugin hook is busy. Retry after its active invocation finishes.';continue;}
    try{
      const result=await item.run(clean(input.event,input.redact),input.context);
      if(result.isError){denied='Plugin hook failed.';continue;}
      let output:unknown;try{output=JSON.parse(result.output);}catch{output=null;}
      if(output&&typeof output==='object'&&'permissionDecision'in output&&(output.permissionDecision==='deny'||output.permissionDecision==='ask'))denied='Plugin hook requires review.';
      else if(result.output)context.push(wrapUntrusted(input.redact(result.output)));
    }catch{denied='Plugin hook failed.';}
  }
  return{context,denied};
}
