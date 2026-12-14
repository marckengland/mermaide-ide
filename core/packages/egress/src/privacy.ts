// What the Privacy page's routes need from Egress (R24.2, R24.3): the audit log, read in pages,
// and local-only mode, read and changed while the Core runs. The server's `PrivacyPort` has
// this shape; the query is the protocol's parsed `EgressLogQuery`.
// SPDX-License-Identifier: Apache-2.0
import { readEgressLog, type EgressLogFilter, type EgressLogPage, type EgressOutcome } from "./audit-log.ts";
import type { Egress } from "./egress.ts";

export interface EgressLogRequest {
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly host?: string | undefined;
  readonly purpose?: string | undefined;
  readonly session?: string | undefined;
  readonly outcome?: EgressOutcome | undefined;
  readonly limit: number;
  readonly cursor?: number | undefined;
  readonly summary: "true" | "false";
}

export interface NetworkModeView {
  readonly localOnly: boolean;
  readonly allowHosts: string[];
}

export interface EgressPrivacy {
  log(request: EgressLogRequest): EgressLogPage;
  mode(): NetworkModeView;
  setMode(request: { readonly localOnly: boolean; readonly allowHosts: readonly string[] }): { readonly mode: NetworkModeView; readonly cut: number };
}

/** The Privacy routes over one Egress. `onModeChange` hears every change (the Core logs it). */
export function egressPrivacy(egress: Egress, options: { readonly onModeChange?: (mode: NetworkModeView, cut: number) => void } = {}): EgressPrivacy {
  const mode = (): NetworkModeView => ({ localOnly: egress.localOnly, allowHosts: [...egress.allowHosts] });
  return {
    log(request) {
      const filter: EgressLogFilter = {
        ...(request.from === undefined ? {} : { from: Date.parse(request.from) }),
        ...(request.to === undefined ? {} : { to: Date.parse(request.to) }),
        ...(request.host === undefined ? {} : { host: request.host }),
        ...(request.purpose === undefined ? {} : { purpose: request.purpose }),
        ...(request.session === undefined ? {} : { session: request.session }),
        ...(request.outcome === undefined ? {} : { outcome: request.outcome }),
      };
      return readEgressLog(egress.auditLog, { filter, limit: request.limit, ...(request.cursor === undefined ? {} : { cursor: request.cursor }), summary: request.summary === "true" });
    },
    mode,
    setMode(request) {
      const { cut } = egress.setNetworkMode(request);
      const now = mode();
      options.onModeChange?.(now, cut);
      return { mode: now, cut };
    },
  };
}
