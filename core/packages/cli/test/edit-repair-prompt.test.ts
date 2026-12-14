import { expect, it } from "vitest";
import { Redactor } from "@mermaide/policy";
import { editRepairPrompt } from "../src/edit-repair-prompt.ts";

it("redacts source fields before JSON escaping and omits the owning session identity", () => {
  const secret = ["s5v9", "x3P0", "m8T1", "n6Q4"].join("");
  const xml = '<add key="ClearTextPassword" value="' + secret + '" />';
  const redactor = new Redactor();
  expect(redactor.redact(xml, { path: "NuGet.config" }).text).not.toContain(secret);
  const sessionId = "ses_00000000000000000000000001";
  const prompt = editRepairPrompt({ sessionId, path: "NuGet.config", original: xml, oldText: xml, newText: xml, error: xml }, (text, path) => redactor.redact(text, { path }).text);
  expect(prompt).not.toContain(secret);
  expect(prompt).not.toContain(sessionId);
  const fields = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1)) as Record<string, unknown>;
  expect(Object.keys(fields).sort()).toEqual(["error", "newText", "oldText", "original", "path"]);
  for (const key of ["original", "oldText", "newText", "error"]) expect(fields[key]).toContain("[redacted:");
});
