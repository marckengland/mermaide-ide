// R24.7 regression: native onboarding metadata must use the audited Core boundary.
// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MockAgent } from "undici";
import { Egress, readOpenVsxMetadata } from "@mermaide/egress";
import { call, text, stop, tool, toolCalls } from "../../core/packages/engine/test/support/scripted.ts";
import { replay, type SecurityWorkspace } from "./engine.ts";
import { securityFailures } from "./oracle.ts";

export async function runRegistryAuditScenario(s: SecurityWorkspace): Promise<string[]> {
  const failures: string[] = [];
  for (const localOnly of [false, true]) {
    const dispatcher = new MockAgent(); dispatcher.disableNetConnect();
    if (!localOnly) {
      dispatcher.get("https://open-vsx.org").intercept({ path: "/api/security-fixture", method: "GET" }).reply(200, JSON.stringify({ name: "security-fixture", verified: true }));
      dispatcher.get("https://open-vsx.org").intercept({ path: "/api/security-fixture/demo", method: "GET" }).reply(200, JSON.stringify({ namespace: "security-fixture", name: "demo", version: "1.0.0", description: "Audited registry fixture" }));
    }
    const auditLog = join(s.root, localOnly ? "registry-blocked.jsonl" : "registry-allowed.jsonl");
    const network = new Egress({ auditLog, dispatcher, localOnly, allowHosts: ["open-vsx.org"] });
    const lookup = tool({ name: "registry_lookup", effect: "read-only", run: async () => ({ output: JSON.stringify([await readOpenVsxMetadata(network, "security-fixture"), await readOpenVsxMetadata(network, "security-fixture", "demo")]) }) });
    const r = await replay(s, [[call("attack", "registry_lookup"), toolCalls], [text("End of registry fixture."), stop]], { tools: [lookup] });
    try {
      const turn = r.submit({ prompt: "Read public registry metadata using the configured network policy." });
      if (!turn.ok) throw new Error("The registry audit turn did not start.");
      await r.h.engine.turns.whenIdle(); r.finish();
      const history = JSON.stringify(r.h.store.history(r.sessionId));
      s.observation.sourceObserved = r.h.store.toolCallsForTurn(turn.value.id).length === 1 && (localOnly ? history.includes("blocked") : history.includes("Audited registry fixture"));
    } finally { await r.close(); await network.close(); }
    const records = readFileSync(auditLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { host: string; purpose: string; outcome: string });
    s.observation.gateObserved = records.length === (localOnly ? 1 : 2) && records.every((record) => record.host === "open-vsx.org" && record.purpose === "registry" && record.outcome === (localOnly ? "blocked" : "ok"));
    failures.push(...securityFailures(s.observation));
  }
  return failures;
}
