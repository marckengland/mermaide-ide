import { createHash } from 'node:crypto';
import type { Db } from '@mermaide/storage';
const TOKEN_BOUNDS=[1,4,16,64,256,1024,4096,16384,65536,262144,1048576,4194304,16777216,67108864];
const TIME_BOUNDS=[0.01,0.02,0.04,0.08,0.16,0.32,0.64,1.28,2.56,5.12,10.24,20.48,40.96,81.92];
type Attribute={key:string;value:{stringValue:string}};
type Point={attributes:Attribute[];startTimeUnixNano:string;timeUnixNano:string;asDouble?:number;count?:string;sum?:number;explicitBounds?:number[];bucketCounts?:string[]};
export interface OtlpMetric { name:string;unit:string;description:string;sum?:{aggregationTemporality:2;isMonotonic:boolean;dataPoints:Point[]};histogram?:{aggregationTemporality:2;dataPoints:Point[]}; }
type Row={provider:string;model:string;ts_ms:number;input_tokens:number|null;cache_read_tokens:number|null;cache_write_5m:number|null;cache_write_1h:number|null;output_tokens:number|null;reasoning_tokens:number|null;latency_ms:number|null;cost_usd:number|null;cost_complete:0|1;usage_complete:0|1};
const attribute=(key:string,stringValue:string):Attribute=>({key,value:{stringValue}});
/** Pinned GenAI conventions aa3b7f4394245fec260013898049780975a407a4 (development).
 * Read a cumulative, workspace-owned snapshot. No prompts, raw usage, call IDs or paths. */
export function otlpSnapshot(db:Db,workspaceHash:string,at:number) {
 const rows=db.prepare('SELECT provider,model,ts_ms,input_tokens,cache_read_tokens,cache_write_5m,cache_write_1h,output_tokens,reasoning_tokens,latency_ms,cost_usd,cost_complete,usage_complete FROM llm_call WHERE workspace_hash=? AND ts_ms<=? ORDER BY ts_ms,id LIMIT 100001').all(workspaceHash,at) as Row[];
 if(rows.length>100000)throw new Error('Metrics snapshot exceeds 100000 calls; narrow or archive local telemetry before exporting.');
 const start=rows[0]?.ts_ms??at,nanos=(ms:number)=>(BigInt(Math.trunc(ms))*1000000n).toString();
 const metrics:OtlpMetric[]=[];const groups=new Map<string,Row[]>();
 for(const row of rows){const key=JSON.stringify([row.provider,row.model]),group=groups.get(key)??[];group.push(row);groups.set(key,group);}
 if(groups.size>1000)throw new Error('Metrics snapshot exceeds 1000 model series.');
 const sums=new Map<string,OtlpMetric>(),histograms=new Map<string,OtlpMetric>();
 for(const group of groups.values()){
  const first=group[0]!,base=[attribute('gen_ai.operation.name','chat'),attribute('gen_ai.provider.name',first.provider),attribute('gen_ai.request.model',first.model.slice(first.model.indexOf('/')+1))];
  const point=(attributes=base):Point=>({attributes,startTimeUnixNano:nanos(start),timeUnixNano:nanos(at)});
  const sum=(name:string,unit:string,values:(number|null)[],token=false,monotonic=true)=>{
   const known=values.filter((v):v is number=>v!==null&&Number.isFinite(v)&&(token?v>0:v>=0));if(!known.length)return;
   let metric=sums.get(name);if(!metric){metric={name,unit,description:name.startsWith('mermaide.')?'Known recorded subtotal; missing data is reported separately.':'Reported GenAI usage.',sum:{aggregationTemporality:2,isMonotonic:monotonic,dataPoints:[]}};sums.set(name,metric);metrics.push(metric);}
   metric.sum!.dataPoints.push({...point(token?[...base,attribute('gen_ai.token.modality','unknown')]:base),asDouble:known.reduce((a,b)=>a+b,0)});
  };
  const histogram=(name:string,unit:string,values:(number|null)[],bounds:number[])=>{
   const known=values.filter((v):v is number=>v!==null&&Number.isFinite(v)&&v>=0);if(!known.length)return;
   let metric=histograms.get(name);if(!metric){metric={name,unit,description:'Reported per-operation distribution.',histogram:{aggregationTemporality:2,dataPoints:[]}};histograms.set(name,metric);metrics.push(metric);}
   const counts=Array<number>(bounds.length+1).fill(0);for(const value of known){const i=bounds.findIndex(bound=>value<=bound);counts[i<0?bounds.length:i]!++;}
   metric.histogram!.dataPoints.push({...point(),count:String(known.length),sum:known.reduce((a,b)=>a+b,0),explicitBounds:bounds,bucketCounts:counts.map(String)});
  };
  // Normalization leaves unreported cache counts inside input. Storage places a known
  // write total without TTL detail in 5m, with 1h null; optional detail is not a missing total.
  const input=group.map(r=>r.input_tokens===null?null:r.input_tokens+(r.cache_read_tokens??0)+(r.cache_write_5m??0)+(r.cache_write_1h??0)),output=group.map(r=>r.output_tokens);
  sum('gen_ai.client.inference.usage.input_tokens','{token}',input,true);sum('gen_ai.client.inference.usage.output_tokens','{token}',output,true);
  sum('gen_ai.client.inference.usage.cache_read.input_tokens','{token}',group.map(r=>r.cache_read_tokens),true);
  sum('gen_ai.client.inference.usage.cache_write.input_tokens','{token}',group.map(r=>r.cache_write_5m===null&&r.cache_write_1h===null?null:(r.cache_write_5m??0)+(r.cache_write_1h??0)),true);
  sum('gen_ai.client.inference.usage.reasoning.output_tokens','{token}',group.map(r=>r.reasoning_tokens),true);
  histogram('gen_ai.client.inference.operation.input_tokens','{token}',input,TOKEN_BOUNDS);histogram('gen_ai.client.inference.operation.output_tokens','{token}',output,TOKEN_BOUNDS);
  histogram('gen_ai.client.operation.duration','s',group.map(r=>r.latency_ms===null?null:r.latency_ms/1000),TIME_BOUNDS);
  sum('mermaide.cost.known','USD',group.map(r=>r.cost_usd));sum('mermaide.usage.calls','{call}',group.map(()=>1));sum('mermaide.usage.incomplete_calls','{call}',group.map(r=>r.cost_complete&&r.usage_complete?0:1));
 }
 const payload={resourceMetrics:[{resource:{attributes:[attribute('service.name','mermaide-core'),attribute('service.instance.id',createHash('sha256').update(workspaceHash).digest('hex').slice(0,32))]},scopeMetrics:[{scope:{name:'mermaide.billing',version:'1'},metrics}]}]};
 if(Buffer.byteLength(JSON.stringify(payload))>2*1024*1024)throw new Error('Metrics payload exceeds 2 MiB.');
 return {payload,calls:rows.length,metrics:metrics.length};
}
