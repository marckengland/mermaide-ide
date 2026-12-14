import type{CrewStatus,CrewSettings,PutCrewSettings,CrewDispatch,CrewDispatchReceipt}from"@mermaide/protocol";
export interface CrewPort {credentialChanged(name:string):void;status():CrewStatus;settings():CrewSettings;configure(input:PutCrewSettings):CrewSettings;refresh():Promise<void>;dispatch(input:CrewDispatch):Promise<CrewDispatchReceipt>;link(id?:string):{url:string}}
