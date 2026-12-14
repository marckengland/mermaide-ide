import assert from "node:assert/strict";
import test from "node:test";
import { customAgentReply } from "../../build/scripts/custom-agents-smoke.mjs";

test("the custom-agent fake delegates, checks isolation, and requires the child's summary", () => {
  const parent = { messages: [{ role: "system", content: "PACKAGED_CUSTOM_AGENT_PARENT_V1" }, { role: "user", content: "PACKAGED_PARENT_PRIVATE_PROMPT" }] };
  assert.equal(customAgentReply(""), undefined); assert.equal(customAgentReply(null), undefined);
  const first = customAgentReply(parent);
  assert.equal(customAgentReply(JSON.stringify(parent)).finish, "tool_calls");
  assert.equal(first.finish, "tool_calls"); assert.equal(first.delta.tool_calls[0].function.name, "task");
  const args = JSON.parse(first.delta.tool_calls[0].function.arguments); assert.equal(args.agent, "packaged-child"); assert.ok(!args.prompt.includes("PACKAGED_PARENT_PRIVATE_PROMPT"));
  assert.equal(customAgentReply({ messages: [{ role: "system", content: "PACKAGED_CUSTOM_AGENT_CHILD_V1" }] }).delta.content, "Packaged custom child summary.");
  assert.match(customAgentReply({ messages: [{ role: "system", content: "PACKAGED_CUSTOM_AGENT_CHILD_V1" }, ...parent.messages.slice(1)] }).delta.content, /ISOLATION FAILED/);
  assert.equal(customAgentReply({ messages: [...parent.messages, { role: "tool", content: "Packaged custom child summary." }] }).delta.content, "Packaged custom delegation complete.");
  assert.match(customAgentReply({ messages: [...parent.messages, { role: "tool", content: "wrong summary" }] }).delta.content, /MISSING/);
  assert.equal(customAgentReply({ messages: [{ role: "user", content: "PACKAGED_CUSTOM_AGENT_PARENT_V1" }] }), undefined);
});
