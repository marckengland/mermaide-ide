import { parseArgs } from "node:util";
import { CodeReviewTarget,SessionId } from "@mermaide/protocol";
export function parseReviewArgs(argv:readonly string[]) {
 const {values:v}=parseArgs({args:[...argv],strict:true,allowPositionals:false,options:{workspace:{type:"string"},"data-dir":{type:"string"},staged:{type:"boolean"},base:{type:"string"},head:{type:"string"},pr:{type:"string"},session:{type:"string"},security:{type:"boolean"},json:{type:"boolean"},timeout:{type:"string"},"install-hook":{type:"boolean"},approve:{type:"string"}}});
 const scopes=Number(!!v.staged)+Number(!!v.session)+Number(!!v.pr)+Number(!!v.base&&!v.pr);
 if(!v["install-hook"]&&scopes!==1||v["install-hook"]&&(scopes||v.head||v.security)||v.head&&!v.base||v.pr&&!v.base||v.approve&&!v["install-hook"])throw new Error("Choose exactly one review source: --staged, --session, --base [--head], or --pr with --base. Hook installation is a separate operation.");
 const target=v["install-hook"]?null:CodeReviewTarget.parse(v.staged?{kind:"staged"}:v.session?{kind:"session",sessionId:SessionId.parse(v.session)}:v.pr?{kind:"pr",number:Number(v.pr),base:v.base}:{kind:"git",base:v.base,head:v.head??"HEAD"});
 const timeout=Number(v.timeout??1800);if(!Number.isInteger(timeout)||timeout<1||timeout>7200)throw new Error("Review timeout must be 1–7200 seconds.");
 return {target,timeout,workspace:v.workspace,dataDir:v["data-dir"],security:!!v.security,json:!!v.json,installHook:!!v["install-hook"],approval:v.approve};
}
