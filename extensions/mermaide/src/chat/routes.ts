import type { RouteId } from "@mermaide/protocol";

/**
 * What a chat view may read from the Core directly: the session's cost, the pickers' options
 * (usable models, agents), and session search. Everything that changes state (sending,
 * steering, renaming, exporting) goes through the host's chat store as `chat.*` messages.
 */
export const CHAT_ROUTES: ReadonlySet<RouteId> = new Set<RouteId>(["listArtifacts", "saveArtifact", "getArtifact", "listSpecs", "getSpecMap", "listChanges", "getDecisions", "postDecisionFeedback", "getSessionGoal", "listCommands", "getUsage", "getSpecRun", "listTaskReceipts", "listCatalogModels", "listProviders", "listAgents", "searchSessions", "getPromptContext"]);
