import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Session, Turn } from "@mermaide/protocol";
import { approvePendingConfig, startCore, until, type Cleanup, type LiveCore } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const models = (api: string) => `version: 1\nproviders:\n  fake: { name: Fake, sdk: openai-compatible, api: '${api}', env: [FAKE_API_KEY] }\n  unavailable: { name: Missing, sdk: openai-compatible, api: 'https://missing.example/v1', env: [MERMAIDE_ROLE_FIXTURE_ABSENT] }\nmodels:\n  fake/base: {}\n  fake/ui: {}\n  fake/workspace: {}\n  fake/review: {}\n  fake/pinned: {}\n  unavailable/model: {}\nroles:\n  default: [fake/base]\n  frontend: [unavailable/model, fake/ui]\n  review: [fake/review]\nroleGlobs:\n  frontend: ['web/**']\n`;
async function send(core: LiveCore, options: { agent?: string; model?: string; file?: boolean } = {}) {
  const created = await core.bridge.call("createSession", { body: { title: "Role fixture", ...("model" in options ? { model: options.model } : {}), ...(options.agent ? { agent: options.agent } : {}) } });
  if (!created.ok) throw new Error(created.error.message);
  const session = Session.parse(created.value);
  const submitted = await core.bridge.call("createTurn", { params: { id: session.id }, body: { prompt: "Explain the fixture.", ...(options.file ? { references: [{ type: "reference", kind: "file", label: "#File web/app.tsx", source: "web/app.tsx", text: "export const app = 1;" }] } : {}) } });
  if (!submitted.ok) throw new Error(submitted.error.message);
  return Turn.parse(submitted.value);
}

it("uses file and agent roles in real calls while an explicit model pin remains authoritative", async () => {
  const core = await startCore(cleanups, { replies: [{ pieces: ["ok"], pauseMs: 0 }], models, env: { MERMAIDE_ROLE_FIXTURE_ABSENT: "" }, files: { "web/app.tsx": "export const app = 1;" } });
  await send(core, { file: true }); await until(() => core.bodies.length >= 1, "frontend role call");
  expect(core.bodies[0]).toMatchObject({ model: "ui" });
  await send(core, { agent: "review" }); await until(() => core.bodies.length >= 2, "review role call");
  expect(core.bodies[1]).toMatchObject({ model: "review" });
  await send(core, { agent: "review", model: "fake/pinned", file: true }); await until(() => core.bodies.length >= 3, "explicit model call");
  expect(core.bodies[2]).toMatchObject({ model: "pinned" });
});

it("removes changed workspace routing immediately and restores it only after another exact-content review", async () => {
  const core = await startCore(cleanups, { replies: [{ pieces: ["ok"], pauseMs: 0 }], models, env: { MERMAIDE_ROLE_FIXTURE_ABSENT: "" }, files: { "web/app.tsx": "export const app = 1;", ".mermaide/models.yaml": "version: 1\nroles:\n  frontend: [fake/workspace]\n" } });
  await send(core, { file: true }); await until(() => core.bodies.length >= 1, "reviewed workspace role call");
  expect(core.bodies[0]).toMatchObject({ model: "workspace" });
  writeFileSync(join(core.workspace, ".mermaide/models.yaml"), "version: 1\nroles:\n  frontend: [fake/base]\n");
  await send(core, { file: true }); await until(() => core.bodies.length >= 2, "quarantined workspace role call");
  expect(core.bodies[1]).toMatchObject({ model: "ui" });
  await approvePendingConfig(core);
  await send(core, { file: true }); await until(() => core.bodies.length >= 3, "reapproved workspace role call");
  expect(core.bodies[2]).toMatchObject({ model: "base" });
});
