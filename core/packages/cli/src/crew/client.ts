import {z} from "zod";
import {isLoopback,type EgressRequest} from "@mermaide/egress";
import {boundedJson,checkedEndpoint} from "../billing-transport.ts";
export const CREW_VERSION="0.13.0";
export function crewOrigin(raw:string):string {const url=checkedEndpoint(raw);if(url.pathname!=="/"||url.protocol!=="https:"&&!(url.protocol==="http:"&&isLoopback(url.hostname)))throw Error("Crew needs an HTTPS or loopback origin without paths or credentials.");return url.origin;}
const Key=z.string().min(1).max(200).refine(value=>!/[\x00-\x1f\x7f]/.test(value));
const Session=z.object({key:Key,title:z.string().max(2000).optional(),running:z.boolean()});
const Job=z.object({id:Key,name:z.string().max(2000),enabled:z.boolean(),schedule:z.string().max(2000),last_status:z.string().max(100).nullable(),is_running:z.boolean().optional()});
export interface CrewInventory {sessions:z.infer<typeof Session>[];jobs:z.infer<typeof Job>[]}
interface Options {baseURL:string;token:string;signal:AbortSignal;fetch:(url:string,request:EgressRequest)=>Promise<Response>}
/** Pinned dashboard contract. Unknown fields are discarded before any caller sees data. */
export class CrewClient {
 readonly #o:Options;readonly #origin:string;readonly #cookie:string;
 constructor(options:Options){this.#origin=crewOrigin(options.baseURL);if(!/^(?:mc_token_[1-9][0-9]{0,4}=)?[A-Za-z0-9_.-]{1,8192}$/.test(options.token))throw Error("Crew credential is invalid.");this.#cookie=options.token.startsWith("mc_token_")&&options.token.includes("=")?options.token:`mc_token_${new URL(this.#origin).port||"5476"}=${options.token}`;this.#o=options;}
 async #json(path:string,body?:unknown):Promise<unknown>{
  try{const response=await this.#o.fetch(new URL(path,this.#origin).href,{purpose:"crew",method:body===undefined?"GET":"POST",headers:{Origin:this.#origin,Cookie:this.#cookie,...(body===undefined?{}:{"content-type":"application/json"})},redirect:"error",signal:AbortSignal.any([this.#o.signal,AbortSignal.timeout(5000)]),...(body===undefined?{}:{body:JSON.stringify(body)})});
   if(!response.ok||response.status>=300){await response.body?.cancel();throw Error("Crew request refused.");}return await boundedJson(response,256*1024);
  }catch{throw Error("Crew request failed or returned an invalid response.");}
 }
 async version():Promise<string>{const value=z.object({version:z.literal(CREW_VERSION)}).safeParse(await this.#json("/api/version"));if(!value.success)throw Error("Crew version is not supported.");return value.data.version;}
 async inventory():Promise<CrewInventory>{const [sessions,jobs]=await Promise.all([this.#json("/api/chat/slots"),this.#json("/api/crons")]);return{sessions:z.array(Session).max(200).parse(sessions),jobs:z.object({jobs:z.array(Job).max(200)}).parse(jobs).jobs};}
 async create(name:string){return Session.parse(await this.#json("/api/chat/slots",{name,title:"Mermaide dispatch",mode:"trust_reads"}));}
 async send(slot:string,message:string){return z.object({ok:z.literal(true),slot:Key.optional(),queued:z.boolean().optional(),queue_id:Key.optional()}).refine(value=>value.slot===slot||value.queued===true,"Missing Crew dispatch acknowledgement.").parse(await this.#json("/api/chat?ws=1",{slot,message}));}
}
