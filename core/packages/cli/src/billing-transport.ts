import { isLoopback, type Egress } from '@mermaide/egress';
import { parseProviderBalance } from '@mermaide/telemetry';
import type { BalanceAdapter } from '@mermaide/protocol';

/** Bound decoded response bytes as well as Content-Length; never include a vendor body in errors. */
export async function boundedJson(response: Response, limit = 65536): Promise<unknown> {
  if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw new Error('Response exceeds the size limit.'); }
  const reader=response.body?.getReader(); if(!reader)throw new Error('Empty response.');
  const parts:Uint8Array[]=[];let size=0;
  try { for(;;){const next=await reader.read();if(next.done)break;size+=next.value.length;if(size>limit)throw new Error('Response exceeds the size limit.');parts.push(next.value);} }
  finally { await reader.cancel().catch(()=>undefined);reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown; } catch { throw new Error('Response is not valid JSON.'); }
}
export function checkedEndpoint(raw:string):URL {
  const url=new URL(raw);
  if(url.username||url.password||url.search||url.hash||url.protocol!=='https:' && !(url.protocol==='http:'&&isLoopback(url.hostname)))throw new Error('Use HTTPS or loopback HTTP without embedded credentials, query or fragment.');
  return url;
}
export async function fetchProviderBalance(input:{adapter:BalanceAdapter;baseURL:string;apiKey:string;egress:Egress;signal:AbortSignal}) {
  const base=checkedEndpoint(input.baseURL);
  const path={deepseek:'/user/balance',openrouter:'/api/v1/credits',moonshot:'/v1/users/me/balance'}[input.adapter];
  const target=new URL(path,base.origin);
  let response:Response;
  try { response=await input.egress.fetch(target.href,{purpose:'billing',method:'GET',headers:{authorization:'Bearer '+input.apiKey},redirect:'error',signal:AbortSignal.any([input.signal,AbortSignal.timeout(15000)])}); }
  catch(error){ if(error instanceof Error && /blocked in local-only/.test(error.message))throw error; throw new Error('Balance request failed; redirects are refused.'); }
  if(!response.ok){await response.body?.cancel();throw new Error(`Balance request returned HTTP ${response.status}. OpenRouter requires a management credential for credits.`);}
  try{return parseProviderBalance(input.adapter,await boundedJson(response));}catch(error){if(error instanceof Error&&/size limit/.test(error.message))throw error;throw new Error('The provider returned an invalid balance response.');}
}
