import { afterEach, expect, it } from "vitest";
import { DecisionService } from "../src/decisions/service.ts";
import type { DecisionLog } from "../src/decisions/types.ts";

const input = { point: "task_role" as const, state: "Task", questions: { role: { type: "choice" as const, instructions: "Choose role", criteria: { frontend: null, backend: null } } } };
const context = () => ({ workspaceHash: "workspace", sessionId: "ses_00000000000000000000000001", turnId: "trn_00000000000000000000000001", messageId: "message", localOnly: false, signal: new AbortController().signal, fallback: { role: "backend" }, eligible: { role: ["frontend", "backend"] } });
const fit = { temperature: 2, sampleCount: 200, trainCount: 160, validationCount: 40, lossBefore: 1.2, lossAfter: 0.8, probabilities: { frontend: 0.75, backend: 0.25 } };
const instances: DecisionService[] = [];
afterEach(() => { for (const service of instances.splice(0)) service.close(); });

it("applies a validated temperature to cached raw predictions before confidence gating", async () => {
  let fitted = false, calls = 0;
  const logs: DecisionLog[] = [];
  const service = new DecisionService({ settings: () => ({ mode: "on" }), redact: text => text, record: row => { logs.push(row); },
    backend: () => ({ id: "builtin", identity: "fixture", local: true, run: async () => { calls++; return { model: "fixture", response: { answers: { role: { type: "choice", probabilities: { frontend: 0.9, backend: 0.1 } } } } }; } }),
    calibrate: () => fitted ? fit : null,
  });
  instances.push(service);
  expect(await service.decide(input, context())).toMatchObject({ effective: { role: "frontend" }, acted: true });
  fitted = true;
  const result = await service.decide(input, context());
  expect(result).toMatchObject({ cached: true, effective: { role: "backend" }, reason: "low_confidence", acted: false,
    prediction: { role: { probabilities: { frontend: 0.75, backend: 0.25 }, confidence: 0.5 } },
    provenance: { role: { calibration: "temperature", temperature: 2, sampleCount: 200, rawProbabilities: { frontend: 0.9, backend: 0.1 } } },
  });
  expect(calls).toBe(1);
  expect(logs[1]?.backendIdentity).toMatch(/^[0-9a-f]{64}$/);
});

it.each([
  { ...fit, sampleCount: 199 },
  { ...fit, validationCount: 39 },
  { ...fit, lossAfter: 1.3 },
  { ...fit, temperature: 0 },
])("rejects unsupported calibration evidence instead of acting on it", (invalid) => {
  const service = new DecisionService({ settings: () => ({ mode: "on" }), redact: text => text, record: () => {},
    backend: () => ({ id: "builtin", identity: "fixture", local: true, run: async () => ({ model: "fixture", response: { answers: { role: { type: "choice", probabilities: { frontend: 0.9, backend: 0.1 } } } } }) }),
    calibrate: () => invalid,
  });
  instances.push(service);
  return expect(service.decide(input, context())).resolves.toMatchObject({ reason: "invalid", acted: false, effective: { role: "backend" } });
});
