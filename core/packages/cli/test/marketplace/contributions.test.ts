import { join } from "node:path";
import { expect, it } from "vitest";
import { PromptTemplate } from "@mermaide/protocol";
import { inspectPackage } from "../../src/packages/format.ts";
import { packageContributions } from "../../src/marketplace/contributions.ts";
import { marketplaceFixture } from "./support.ts";
it("registers explicit prompt templates using valid native template identities", async () => {
 const h = await marketplaceFixture();
 try {
  const original = inspectPackage(h.bytes), pkg = { ...original, manifest: { ...original.manifest, type: "prompt-pack" as const, contributes: { prompts: ["notes/*.md"] } }, files: [{ path: "notes/Explain.md", executable: false, bytes: Buffer.from("Explain {{selection}}.") }] };
  const templates = packageContributions(pkg, "/managed", "/workspace", "/data").templates;
  expect(templates).toHaveLength(1); expect(PromptTemplate.parse(templates[0])).toMatchObject({ version: "1.0.0", text: "Explain {{selection}}." });
 } finally { h.close(); }
});
it("projects only declared agent, command, hook and steering resources in their native formats", async () => {
 const h = await marketplaceFixture();
 try {
  const original = inspectPackage(h.bytes), files = [
   { path: "agents/helper.md", text: "---\nname: helper\ndescription: A local helper\ntools: [read]\n---\nInspect the requested file.\n" },
   { path: "commands/explain.md", text: "---\ndescription: Explain the selection\n---\nExplain $ARGUMENTS.\n" },
   { path: "hooks/local.json", text: JSON.stringify({ version: "v1", hooks: [{ name: "Local check", trigger: "PreToolUse", action: { type: "command", command: "node --version" } }] }) },
   { path: "steering/guide.md", text: "---\ninclusion: manual\n---\nUse the existing conventions.\n" },
   { path: "unused/hidden.md", text: "---\nname: hidden\ndescription: Incidental file\n---\nDo not load this.\n" },
  ].map(file => ({ path: file.path, bytes: Buffer.from(file.text), executable: false }));
  const pkg = { ...original, manifest: { ...original.manifest, type: "plugin" as const, contributes: { agents: ["agents/*.md"], commands: ["commands/*.md"], hooks: ["hooks/*.json"], steering: ["steering/*.md"] } }, files };
  const result = packageContributions(pkg, "/managed", "/workspace", "/data");
  expect(result.items.map(item => item.id)).toEqual(["steering:guide", "agent:helper", "command:explain", "hook:local"]);
  expect(result.items.find(item => item.kind === "hook")?.data).toMatchObject({ version: "v1", hooks: [{ name: "Local check", trigger: "PreToolUse" }] });
  expect(result.items.some(item => item.id.includes("hidden"))).toBe(false);
 } finally { h.close(); }
});
it("projects a Pearl with declared skills and local themes without external resource references", async () => {
 const h = await marketplaceFixture();
 try {
  const original = inspectPackage(h.bytes), pearl = { ...original, manifest: { ...original.manifest, type: "pearl" as const } };
  const result = packageContributions(pearl, "/managed", "/workspace", "/data");
  expect(result.items.map(item => item.kind)).toEqual(["pearl", "skill"]); expect(result.items[1]?.pearl?.manifest).toBe(join("/managed", "registered", "PEARL.md"));
  const theme = { ...original, manifest: { ...original.manifest, type: "theme" as const, contributes: { themes: ["theme.json"] } }, files: [{ path: "theme.json", executable: false, bytes: Buffer.from('{"type":"dark","colors":{"editor.background":"#112233"}}') }] };
  expect(packageContributions(theme, "/managed", "/workspace", "/data").themes).toMatchObject([{ name: "theme" }]);
  theme.files[0]!.bytes = Buffer.from('{"include":"/private/key"}'); expect(() => packageContributions(theme, "/managed", "/workspace", "/data")).toThrow();
 } finally { h.close(); }
});
