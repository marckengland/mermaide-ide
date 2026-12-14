import { z } from 'zod';
import type { LanguageModelV4, LanguageModelV4StreamPart } from '@mermaide/plugin-api';
import type { ToolContext } from '@mermaide/engine';
import type { PluginContribution } from './runtime.ts';
const count=z.number().int().nonnegative().nullable().optional();
const tokenUsage=z.object({inputTokens:z.object({total:count,noCache:count,cacheRead:count,cacheWrite:count}),outputTokens:z.object({total:count,text:count,reasoning:count})}).passthrough();
const base=z.object({providerMetadata:z.record(z.string(),z.unknown()).optional()}).passthrough();
const Part=z.discriminatedUnion('type',[
  base.extend({type:z.literal('finish'),usage:tokenUsage,finishReason:z.object({unified:z.enum(['stop','length','content-filter','tool-calls','error','other','unknown']),raw:z.string().optional()})}),
  ...(['text-start','text-end','reasoning-start','reasoning-end','tool-input-end'] as const).map(type=>base.extend({type:z.literal(type),id:z.string()})),
  ...(['text-delta','reasoning-delta','tool-input-delta'] as const).map(type=>base.extend({type:z.literal(type),id:z.string(),delta:z.string()})),
  base.extend({type:z.literal('tool-input-start'),id:z.string(),toolName:z.string()}),
  base.extend({type:z.literal('tool-call'),toolCallId:z.string(),toolName:z.string(),input:z.string()}),
  base.extend({type:z.literal('stream-start'),warnings:z.array(z.unknown())}),
  base.extend({type:z.literal('response-metadata')}),base.extend({type:z.literal('raw'),rawValue:z.unknown()}),base.extend({type:z.literal('error'),error:z.unknown()}),
]);
/** Bounded SDK stream transport. The normal ProviderModelClient owns admission and usage. */
export function pluginModel(item:PluginContribution,modelId:string,context:ToolContext):LanguageModelV4 {
  return {specificationVersion:'v4',provider:item.pluginId,modelId,supportedUrls:{},
    async doGenerate(){throw Error('Plugin models use doStream through Core.');},
    async doStream(options){
      const signal=AbortSignal.any([context.signal,...(options.abortSignal?[options.abortSignal]:[])]);
      const {abortSignal:_signal,...wire}=options;
      const payload=JSON.parse(JSON.stringify(wire));
      if(JSON.stringify(payload).length>700000)throw Error('Plugin model request limit.');
      const result=await item.run({modelId,options:payload},{...context,signal});
      if(result.isError)throw Error('Plugin provider failed.');
      const parsed=z.array(Part).max(4096).safeParse(JSON.parse(result.output));
      if(!parsed.success)throw Error('Invalid or unsupported plugin model stream.');
      const parts=parsed.data;
      signal.throwIfAborted();
      return {stream:new ReadableStream<LanguageModelV4StreamPart>({start(controller){for(const part of parts)controller.enqueue(part as unknown as LanguageModelV4StreamPart);controller.close();}})};
    },
  };
}
