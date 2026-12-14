import type { Catalog } from "@mermaide/catalog";
import { DecisionService, type DecisionAdvisor, type DecisionLog } from "@mermaide/engine";
import type { ModelClientFactory } from "@mermaide/providers";
import { applyTemperature, type DecisionStore } from "@mermaide/telemetry";
import { createDecisionBackend } from "./decision-backend.ts";

export function createDecisionRuntime(options: {
  readonly store: DecisionStore;
  readonly factory: ModelClientFactory;
  readonly catalog: () => Catalog;
  readonly chain: () => readonly string[];
  readonly localOnly: () => boolean;
  readonly redact: (text: string) => string;
  readonly onRecorded?: (record: DecisionLog) => void;
}): DecisionService {
  const backend = createDecisionBackend(options);
  return new DecisionService({
    settings: point => options.store.settings().find(setting => setting.point === point),
    backend: context => {
      if (context.workspaceHash !== options.store.workspaceHash) throw new Error("Decision context belongs to another workspace");
      return backend(context);
    },
    redact: options.redact,
    record: row => {
      options.store.append(row);
      try { options.onRecorded?.(row); } catch { /* Notification delivery cannot change a recorded decision. */ }
    },
    reject: (id, reason) => {
      if (!options.store.rejectApplication(id, reason)) return;
      const record = options.store.get(id);
      if (record) {
        const { feedback: _feedback, backendIdentity, inputHash, inputSchemaHash, questionReasons, permission, ...base } = record;
        const projected: DecisionLog = { ...base, ...(backendIdentity === undefined ? {} : { backendIdentity }), ...(inputHash === undefined ? {} : { inputHash }), ...(inputSchemaHash === undefined ? {} : { inputSchemaHash }), ...(questionReasons === undefined ? {} : { questionReasons }), ...(permission === undefined ? {} : { permission }) };
        try { options.onRecorded?.(projected); } catch { /* The receipt remains durable when notification delivery fails. */ }
      }
    },
    calibrate: input => {
      const { probabilities, ...key } = input;
      const fitted = options.store.calibration(key);
      if (!fitted) return null;
      const { datasetHash: _datasetHash, ...evidence } = fitted;
      return { ...evidence, probabilities: applyTemperature(probabilities, evidence.temperature) };
    },
  });
}

export function createDecisionAdvisor(service: DecisionService, options: {
  readonly workspaceHash: string;
  readonly localOnly: (sessionId: string) => boolean;
}): DecisionAdvisor {
  return (request, context) => {
    const localOnly = context.localOnly === true || options.localOnly(context.sessionId);
    return service.decide(request, {
      ...context, workspaceHash: options.workspaceHash, localOnly,
      ...(context.capture ? { capture: application => context.capture!({
        current: () => {
          try { return !localOnly && options.localOnly(context.sessionId) ? "local_only" : application.current(); }
          catch { return "cancelled"; }
        },
        reject: reason => application.reject(reason),
      }) } : {}),
      isCurrent: () => {
        if (!localOnly && options.localOnly(context.sessionId)) return "local_only";
        return context.isCurrent?.() ?? true;
      },
    });
  };
}
