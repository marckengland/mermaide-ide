import { expect, it } from "vitest";
import { parseCommand } from "../src/args.ts";
it("parses bounded queue commands and rejects ambiguous cancellation or extra arguments",()=>{
  expect(parseCommand(["jobs","--json"])).toMatchObject({ok:true,command:{kind:"jobs",args:{action:"list",json:true}}});
  expect(parseCommand(["jobs","cancel","turn:trn_fixture"])).toMatchObject({ok:true,command:{args:{action:"cancel",id:"turn:trn_fixture"}}});
  for(const args of [["cancel"],["list","extra"],["cancel","../../other"],["unknown"]])expect(parseCommand(["jobs",...args]).ok).toBe(false);
});
