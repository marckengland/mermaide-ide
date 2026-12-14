import { expect, it } from "vitest";
import { parseCommand } from "../src/args.ts";
it("parses chat and explicit session attachment without changing bare help", () => {
  const id = "ses_00000000000000000000000001";
  expect(parseCommand([])).toEqual({ ok: true, command: { kind: "help" } });
  expect(parseCommand(["chat", "--workspace", "/work", "--data-dir", "/private", "--session", id])).toMatchObject({ ok: true, command: { kind: "chat", args: { workspace: "/work", dataDir: "/private", sessionId: id } } });
  expect(parseCommand(["attach", "--session", id])).toMatchObject({ ok: true, command: { kind: "attach", args: { sessionId: id } } });
  for (const args of [["attach"], ["attach", "--session", "wrong"], ["chat", "--token", "never"], ["chat", "--unsafe"]]) expect(parseCommand(args)).toMatchObject({ ok: false });
});
it("accepts only an inherited nonstandard token descriptor", () => {
  expect(parseCommand(["serve", "--token-fd", "3"])).toMatchObject({ ok: true, command: { kind: "serve", args: { tokenFd: 3 } } });
  for (const fd of ["0", "1", "2", "-1", "999", "abc"]) expect(parseCommand(["serve", "--token-fd", fd])).toMatchObject({ ok: false });
});
