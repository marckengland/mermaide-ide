// Static self-contained JavaScript: bundling must not capture host closures or renamed functions.
export const PLUGIN_WORKER = String.raw`
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
const send=value=>process.stdout.write(JSON.stringify(value)+'\n');
let started=false,active=false,invoking=false,nonce='',sequence=0;
const pending=new Map();
const api=Object.freeze({callTool:(name,args)=>call('tool',{name,args}),secret:name=>call('secret',{name}),fetch:(url,options)=>brokerFetch(url,options)});
async function brokerFetch(input,options={}){
if(Object.keys(options).some(key=>options[key]!==undefined&&!['method','headers','body','signal'].includes(key)))throw Error('Unsupported fetch option');
const request=input instanceof Request?input:null,url=request?request.url:input;
if(typeof url!=='string'&&!(url instanceof URL))throw Error('Use a string, URL or Request');
const signal=options.signal??request?.signal;signal?.throwIfAborted();
const body=options.body??(request&&!['GET','HEAD'].includes(request.method)?await request.text():undefined);
if(body!==undefined&&typeof body!=='string')throw Error('Use a text body');
const headers=Object.fromEntries(new Headers(options.headers??request?.headers??{}));
const result=await call('fetch',{request:{url:String(url),method:(options.method??request?.method??'GET').toUpperCase(),headers,...(body===undefined?{}:{body})}});
signal?.throwIfAborted();
return new Response([101,204,205,304].includes(result.status)?null:result.body,{status:result.status,headers:result.headers});
}
globalThis.fetch=brokerFetch;
function call(method,params){if(!active)return Promise.reject(Error('No active invocation'));const id='p:'+nonce+':'+(++sequence);if(sequence>64)return Promise.reject(Error('Request limit'));return new Promise((resolve,reject)=>{pending.set(id,{resolve,reject});send({jsonrpc:'2.0',id,method,params:{...params,nonce}})});}
// Plugin console output must not become a transport frame or leak diagnostics into Core logs.
for(const key of ['log','info','warn','error','debug','trace'])console[key]=()=>{};
const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
lines.on('line',async line=>{try{
const value=JSON.parse(line);if(value.jsonrpc!=='2.0')throw Error();
if(typeof value.id==='string'&&value.id.startsWith('p:')){const item=pending.get(value.id);if(!item)throw Error();pending.delete(value.id);value.error?item.reject(Error('Broker request denied')):item.resolve(value.result);return;}
if(started||value.id!=='h:1'||!['metadata','invoke'].includes(value.method))throw Error();started=true;
const module=await import(pathToFileURL(process.argv[2]).href),plugin=module.default,modern=plugin?.apiVersion!==undefined;
if(modern&&plugin.apiVersion!=='1')throw Error('Unsupported plugin API');
const tools=modern?plugin.contributions:(module.tools??plugin?.tools);
if(!Array.isArray(tools)||tools.length>(modern?32:16))throw Error();
if(value.method==='metadata'){send({jsonrpc:'2.0',id:value.id,result:tools.map(({name,description,inputSchema,kind,trigger})=>({name,description,inputSchema:inputSchema??{type:'object'},...(modern?{kind,...(trigger?{trigger}:{})}:{})}))});return;}
nonce=value.params.nonce;active=true;invoking=true;const tool=tools.find(tool=>tool.name===value.params.name);if(!tool||(tool.kind==='provider'?typeof tool.createModel!=='function':typeof tool.run!=='function'))throw Error();
let result;
if(tool.kind==='provider'){const model=await tool.createModel(value.params.args.modelId,api);if(model.specificationVersion!=='v4')throw Error('AI SDK v4 required');const response=await model.doStream(value.params.args.options),reader=response.stream.getReader(),parts=[];let bytes=0;for(;;){const item=await reader.read();if(item.done)break;bytes+=JSON.stringify(item.value).length;if(bytes>700000||parts.length>=4096)throw Error('Provider output limit');parts.push(item.value);}result={output:JSON.stringify(parts)};}
else result=await tool.run(value.params.args,api);active=false;
if(pending.size)throw Error();send({jsonrpc:'2.0',id:value.id,result});
}catch{active=false;send(invoking?{jsonrpc:'2.0',id:'h:1',result:{output:'Plugin operation failed.',isError:true}}:{jsonrpc:'2.0',id:'h:1',error:{code:-32000,message:'Plugin operation failed'}});}});
`;
