import { definePlugin, defineTool, defineProvider, onHook, defineConnector, defineContextSource, defineUsageExporter } from '@mermaide/plugin-api';
export default definePlugin({apiVersion:'1',contributions:[
  defineTool({name:'hello',description:'Local greeting',inputSchema:{type:'object'},run:async()=>({output:'Hello from the SDK'})}),
  defineProvider({name:'sample_model',description:'Local compatibility model',createModel:modelId=>({specificationVersion:'v4',provider:'sample',modelId,supportedUrls:{},async doGenerate(){throw Error('Use streaming');},async doStream(){return{stream:new ReadableStream({start(controller){controller.enqueue({type:'text-start',id:'answer'});controller.enqueue({type:'text-delta',id:'answer',delta:'Local SDK reply'});controller.enqueue({type:'text-end',id:'answer'});controller.enqueue({type:'finish',finishReason:{unified:'stop',raw:'stop'},usage:{inputTokens:{total:1,noCache:1,cacheRead:0,cacheWrite:0},outputTokens:{total:1,text:1,reasoning:0}}});controller.close();}})};}})}),
  onHook({name:'guard',description:'Pure local policy callback',trigger:'PreToolUse',run:async()=>({output:JSON.stringify({permissionDecision:'allow'})})}),
  defineConnector({name:'notes',description:'Read-only configuration proposal',run:async()=>({output:'# Proposed instructions\nReview before importing.'})}),
  defineContextSource({name:'context',description:'Explicit local context',run:async()=>({output:'Sample context is untrusted data.'})}),
  defineUsageExporter({name:'usage',description:'Explicit local usage export',run:async counters=>({output:JSON.stringify(counters)})}),
]});
