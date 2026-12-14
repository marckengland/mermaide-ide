import type { CoreCall } from "../chat/store.ts";
export interface BillingCredentialPorts {
 input(options:{prompt:string;password:boolean;validateInput:(value:string)=>string|undefined}):Promise<string|undefined>;
 call:CoreCall;
 notice(message:string):void;
 translate?:(message:string)=>string;
}
/** Native entry keeps secret values outside webview state and tracked settings. */
export async function storeBillingCredential(ports:BillingCredentialPorts):Promise<void> {
 const t=ports.translate??((message:string)=>message);
 const validate=(value:string)=>/^billing:[a-zA-Z0-9._-]{1,100}$/.test(value)?undefined:t("Use a credential name such as billing:collector.");
 const name=await ports.input({prompt:t("Billing credential name (billing:name). Saving replaces that named credential."),password:false,validateInput:validate});
 if(name===undefined)return;if(validate(name)){ports.notice(t("Use a credential name such as billing:collector."));return;}
 const value=await ports.input({prompt:t("Credential value (stored in the OS keychain, never returned to the panel)"),password:true,validateInput:value=>value.trim()?undefined:t("Enter a credential value.")});
 if(value===undefined)return;if(!value.trim()){ports.notice(t("The credential was not saved."));return;}
 const result=await ports.call("putSecret",{params:{name},body:{value}});
 ports.notice(result.ok?t("Billing credential saved. Enter its name in billing settings."):t("The billing credential could not be saved."));
}
