import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Egress } from "../../../../core/packages/egress/src/index.ts";
import { PhoneClient } from "../../../../core/packages/companion/src/index.ts";
import { startNativeFixture } from "./fixture.mjs";

const until = async (read, expected) => { const deadline = Date.now() + 8000; while (await read() !== expected) { if (Date.now() > deadline) throw new Error("The isolated companion state did not become ready."); await new Promise(resolve => setTimeout(resolve, 20)); } };
const fixture = await startNativeFixture(), net = new Egress({ localOnly: true, caFiles: [fixture.cert], auditLog: join(fixture.root, "probe-egress.jsonl") });
const { origin, token } = JSON.parse(readFileSync(fixture.manifest, "utf8"));
const control = async (path, body) => { const response = await net.fetch(origin + path, { purpose: "test", method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer " + token, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); assert.equal(response.status, 200); return response.json(); };
let saved = null, dropped = false, armLoss = false;
const phone = new PhoneClient({ name: "Native probe", random: randomBytes, store: { load: async () => saved, save: async value => { saved = structuredClone(value); }, clear: async () => { saved = null; } }, changed: () => {}, fetch: async (input, init) => {
  const response = await net.fetch(String(input), { ...init, purpose: "test", ...(typeof init?.body === "string" ? { body: init.body } : {}) });
  if (armLoss && !dropped && init?.method === "GET") { const value = await response.clone().json(); if (value.packets?.some(packet => packet.kind === "frame")) { dropped = true; await response.body?.cancel(); throw new Error("Lost isolated acknowledgement"); } }
  return response;
} });
try {
  const offer = await control("/offer"); await phone.pair(offer.code); await until(() => phone.state.state, "pending");
  const pending = await control("/status"); assert.equal(pending.calls, 0);
  await control("/confirm", { fingerprint: phone.state.device.fingerprint }); await until(() => phone.state.state, "paired");
  assert.equal((await phone.request({ type: "read_session", sessionId: offer.sessionId })).type, "session");
  armLoss = true;
  assert.equal((await phone.request({ type: "submit_reply", sessionId: offer.sessionId, text: "Native probe reply" })).type, "accepted");
  assert.equal(dropped, true);
  let snapshot;
  await until(async () => { snapshot = await phone.request({ type: "read_session", sessionId: offer.sessionId }); return snapshot.type === "session" && snapshot.data.attention.some(item => item.reviewable && item.card.kind === "question"); }, true);
  assert.equal((await control("/status")).calls, 1);
  const question = snapshot.data.attention.find(item => item.reviewable && item.card.kind === "question");
  assert.equal((await phone.request({ type: "answer_attention", sessionId: offer.sessionId, attentionId: question.card.id, reviewDigest: question.reviewDigest, answer: { optionId: null, text: "Native probe answer" } })).type, "accepted");
  await until(async () => (await control("/status")).calls, 2);
  await control("/revoke", {}); await until(() => phone.state.state, "offline"); assert.equal((await control("/status")).calls, 2);
  console.log("PASS: production phone client, HTTPS relay, real Core, lost acknowledgement, question answer, and revocation; two scripted requests only.");
} finally { await phone.close(); await net.close(); await fixture.close(); }
