import { expect, it } from "vitest";
import { parseTerminalSubmission, terminalText, usageText } from "../src/terminal-text.ts";
it("parses built-in commands and keeps their argument text intact", () => {
  expect(parseTerminalSubmission(" /model fake/model ")).toEqual({ kind: "command", command: "model", arguments: "fake/model" });
  expect(parseTerminalSubmission("/goal keep spaces inside this goal")).toMatchObject({ arguments: "keep spaces inside this goal" });
  expect(parseTerminalSubmission("hello\nthere")).toEqual({ kind: "prompt", text: "hello\nthere" });
  expect(() => parseTerminalSubmission("/unknown")).toThrow(/unknown/i);
});
it("strips terminal escape and control bytes from untrusted model and tool content", () => {
  expect(terminalText("hello\u001b[2J\u001b]52;c;c2VjcmV0\u0007\u0000 world\nnext\tcolumn")).toBe("hello world\nnext\tcolumn");
});
it("labels incomplete usage as a lower bound", () => {
  expect(usageText({ group: "session", truncated: true, rows: [] })).toMatch(/incomplete/i);
  expect(usageText({ group: "session", truncated: false, rows: [] })).toContain("$0.0000");
});
