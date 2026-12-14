import type { RouteId } from "@mermaide/protocol";
import type { WebviewGrant } from "../bridge/relay.ts";

/**
 * What the Privacy page may do (R24.2, R24.3): read the egress audit log and local-only mode,
 * and change local-only mode only through the host (`network.set`), which writes the settings
 * first. It isn't granted `putNetworkMode`, so it can't set the Core apart from the settings.
 */
export const PRIVACY_GRANT: WebviewGrant = { routes: new Set<RouteId>(["getEgressLog", "getNetworkMode"]), network: true };
