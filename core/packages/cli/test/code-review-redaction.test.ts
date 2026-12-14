import { expect,it } from "vitest";
import { captureTextFile } from "../src/code-review/source-git.ts";
it("builds diff prompts only from the sanitized complete source and refuses redaction that moves line anchors",()=>{
 const before=Buffer.from("first\nsecret-part\nend\n"),after=Buffer.from("first\nsecret-part\nchanged\n");
 const redact=(text:string)=>text.replaceAll("first\nsecret-part","[HIDDEN]\n[HIDDEN]");
 const captured=captureTextFile("src/a.ts",before,after,redact)!;expect(JSON.stringify(captured.file)).not.toContain("secret-part");expect(captured.frame.after).toContain("[HIDDEN]\n[HIDDEN]");
 expect(()=>captureTextFile("src/a.ts",before,after,text=>text.replaceAll("first\nsecret-part","[HIDDEN]"))).toThrow(/redact|line/i);
});
