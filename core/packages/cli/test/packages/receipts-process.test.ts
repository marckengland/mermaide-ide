import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PublishReceipts } from "../../src/packages/receipts.ts";
it("retains an unsettled durable claim after the owning process is killed",()=>{const root=realpathSync(mkdtempSync(join(tmpdir(),"mpkg-process-")));try{const module=new URL("../../src/packages/receipts.ts",import.meta.url).href;const script=`import {PublishReceipts} from ${JSON.stringify(module)};new PublishReceipts(${JSON.stringify(root)}).claim('acme/registry','a'.repeat(64));process.kill(process.pid,'SIGKILL');`;const child=spawnSync(process.execPath,["--input-type=module","-e",script],{encoding:"utf8",env:{MERMAIDE_TEST:"1",MERMAIDE_KEYCHAIN:"memory"},timeout:10000});expect(child.error).toBeUndefined();expect(child.status===0).toBe(false);const retained=new PublishReceipts(root).claim("acme/registry","a".repeat(64));expect(retained.kind).toBe("existing");expect(retained.record.state).toBe("sending");}finally{rmSync(root,{recursive:true,force:true});}});
