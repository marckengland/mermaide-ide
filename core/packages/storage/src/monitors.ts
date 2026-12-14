import { randomBytes } from "node:crypto";
import { MonitorDefinition, MonitorRecord, type SessionId } from "@mermaide/protocol";
import type { Db } from "./database.ts";
import { createJobStore } from "./jobs.ts";

/** Private definitions and fingerprints persist; observations and command output do not. */
export function createMonitorStore(db: Db, jobs=createJobStore(db)) {
  const get=(id:string):MonitorRecord|undefined=>{
    const row=db.prepare("SELECT record FROM monitors WHERE id=?").get(id) as {record:string}|undefined;
    return row ? MonitorRecord.parse(JSON.parse(row.record)) : undefined;
  };
  const save=(record:MonitorRecord)=>{const value=MonitorRecord.parse(record);db.prepare("UPDATE monitors SET record=? WHERE id=?").run(JSON.stringify(value),value.id);return value;};
  const list=():MonitorRecord[]=>(db.prepare("SELECT record FROM monitors ORDER BY id LIMIT 100").all() as {record:string}[]).map(row=>MonitorRecord.parse(JSON.parse(row.record)));
  return {
    get,list,
    create(definition:MonitorDefinition,sessionId:string,now:number):MonitorRecord {
      return jobs.transaction(()=>{
        if(list().length>=100)throw new Error("A workspace supports at most 100 monitors.");
        const value=MonitorDefinition.parse(definition);
        const record=MonitorRecord.parse({id:"mon_"+randomBytes(16).toString("hex"),definition:value,sessionId:sessionId as SessionId,revision:1,enabled:true,nextDue:now+value.schedule.everySeconds*1000,activeJob:null,lastChecked:null,lastMatched:false,fingerprint:null,outcome:"idle",triggerCount:0,runCount:0,hasError:false});
        db.prepare("INSERT INTO monitors(id,record) VALUES(?,?)").run(record.id,JSON.stringify(record));return record;
      });
    },
    due(now:number):MonitorRecord[]{return list().filter(item=>item.enabled&&!item.activeJob&&item.nextDue<=now);},
    begin(id:string,now:number):{record:MonitorRecord;jobId:string}|undefined{
      return jobs.transaction(()=>{
        const item=get(id);if(!item?.enabled||item.activeJob||item.nextDue>now||jobs.control(now).paused)return;
        const jobId=`monitor:${item.id}:${item.revision}:${item.runCount+1}`;
        jobs.create({id:jobId,kind:"monitor",scope:id,payload:{monitorId:id,revision:item.revision},now});
        const record=save({...item,activeJob:jobId,runCount:item.runCount+1});return {record,jobId};
      });
    },
    control(id:string,revision:number,enabled:boolean,now:number):MonitorRecord{
      return jobs.transaction(()=>{
        const item=get(id);if(!item)throw Object.assign(new Error("No such monitor."),{kind:"not_found"});
        if(item.revision!==revision)throw Object.assign(new Error("Monitor revision changed; reload before controlling it."),{kind:"conflict"});
        if(item.activeJob)jobs.cancel(item.activeJob,now);
        return save({...item,revision:item.revision+1,enabled,activeJob:null,nextDue:now+item.definition.schedule.everySeconds*1000,outcome:enabled?"idle":"cancelled",lastMatched:false,hasError:false});
      });
    },
    remove(id:string,revision:number,now:number):{removed:boolean}{return jobs.transaction(()=>{
      const item=get(id);if(!item)throw Object.assign(new Error("No such monitor."),{kind:"not_found"});
      if(item.revision!==revision)throw Object.assign(new Error("Monitor revision changed; reload before removing it."),{kind:"conflict"});
      if(item.activeJob)jobs.cancel(item.activeJob,now);db.prepare("DELETE FROM monitors WHERE id=?").run(id);return {removed:true};
    });},
    cancelled(id:string,jobId:string,now:number){const item=get(id);if(item?.activeJob===jobId)save({...item,activeJob:null,enabled:false,outcome:"cancelled",lastChecked:now});},
    settle(id:string,jobId:string,result:{matched:boolean;fingerprint:string|null;outcome:MonitorRecord["outcome"];disable?:boolean},now:number):MonitorRecord {
      return jobs.transaction(()=>{
        const item=get(id),job=jobs.get(jobId);
        if(!item?.enabled||item.activeJob!==jobId||!job||job.status==="cancelled")throw new Error("Monitor occurrence is no longer current.");
        return save({...item,activeJob:null,nextDue:now+item.definition.schedule.everySeconds*1000,lastChecked:now,lastMatched:result.matched,fingerprint:result.fingerprint,outcome:result.outcome,triggerCount:item.triggerCount+(result.outcome==="triggered"?1:0),enabled:!result.disable,hasError:["failed","uncertain"].includes(result.outcome)});
      });
    },
  };
}
export type MonitorStore=ReturnType<typeof createMonitorStore>;
