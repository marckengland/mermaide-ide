import type {RouteId} from "@mermaide/protocol";
/** A memory editor can manage reviewed context; it cannot execute arbitrary Core operations. */
export const MEMORY_ROUTES:ReadonlySet<RouteId>=new Set<RouteId>(["getMemorySource","recordMemoryOutcome","listMemory","putMemorySettings","proposeMemory","draftMemory","editMemory","reviewMemory","removeMemory","listSessions"]);
