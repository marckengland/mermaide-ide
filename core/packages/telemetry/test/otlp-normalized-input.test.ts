import { Catalog } from '@mermaide/catalog';
import { SessionId,TurnId } from '@mermaide/protocol';
import { toUsageRecord } from '@mermaide/providers';
import { openDatabase } from '@mermaide/storage';
import { expect,it } from 'vitest';
import { migrate } from '@mermaide/storage';
import { telemetryMigrations } from '../src/migrations.ts';
import { createTelemetryStore } from '../src/store.ts';
import { priceCall } from '../src/price-call.ts';
import { otlpSnapshot } from '../src/otlp.ts';
it.each(['openai','anthropic'] as const)('preserves %s known input totals through normalization and storage without optional TTL detail',provider=>{
 const db=openDatabase(':memory:');migrate(db,telemetryMigrations);const store=createTelemetryStore(db),at=new Date('2026-11-05T00:00:00.000Z'),model=provider+'/test';
 try{
  const catalog=new Catalog({bundled:{version:1,providers:{[provider]:{sdk:provider}},models:{[model]:{price:{input:1,output:1}}}}});
  const usage=toUsageRecord({model,at,request:{sessionId:SessionId.parse('ses_00000000000000000000000001'),turnId:TurnId.parse('trn_00000000000000000000000001'),step:1},finish:{latencyMs:100,providerMetadata:undefined,finishReason:{unified:'stop',raw:'stop'},usage:{inputTokens:{total:provider==='openai'?110:140,noCache:100,cacheRead:provider==='openai'?10:30,cacheWrite:provider==='openai'?undefined:10},outputTokens:{total:20,text:20,reasoning:undefined},raw:provider==='openai'?{prompt_tokens:110,prompt_tokens_details:{cached_tokens:10},completion_tokens:20}:{input_tokens:100,cache_read_input_tokens:30,cache_creation_input_tokens:10,output_tokens:20}}}});
  store.record(priceCall({catalog,workspaceHash:'a'.repeat(32),usage}));const snapshot=otlpSnapshot(db,'a'.repeat(32),at.getTime()+1000),metrics=snapshot.payload.resourceMetrics[0]!.scopeMetrics[0]!.metrics;
  expect(metrics.find(m=>m.name==='gen_ai.client.inference.usage.input_tokens')?.sum?.dataPoints[0]?.asDouble).toBe(provider==='openai'?110:140);
  expect(metrics.find(m=>m.name==='gen_ai.client.inference.operation.input_tokens')?.histogram?.dataPoints[0]?.sum).toBe(provider==='openai'?110:140);
  const writes=metrics.find(m=>m.name==='gen_ai.client.inference.usage.cache_write.input_tokens');if(provider==='anthropic')expect(writes?.sum?.dataPoints[0]?.asDouble).toBe(10);else expect(writes).toBeUndefined();
 }finally{store.close();}
});
