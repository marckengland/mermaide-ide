import { ArtifactContent, ArtifactOpen, type SessionId } from "@mermaide/protocol";
import type { WebviewPort } from "../bridge/relay.ts";
import type { WebviewCallError } from "@mermaide/protocol";
type CallResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: WebviewCallError };

/** Native previews resolve opaque IDs afresh; webviews cannot supply paths or trusted content. */
export function artifactNavigation(read: (params: { id: SessionId; artifact: string }) => Promise<CallResult<unknown>>, open: (value: ArtifactContent) => Promise<void>, lifetime: { readonly generation?: () => unknown; readonly alive?: () => boolean } = {}) {
  return (port: WebviewPort, raw: unknown): boolean => {
    if (!raw || typeof raw !== "object" || !("type" in raw) || raw.type !== "artifact.open") return false;
    const parsed = ArtifactOpen.safeParse(raw);
    const reply = (result: CallResult<unknown>) => { if (lifetime.alive?.() !== false && "id" in raw && typeof raw.id === "string") void port.postMessage({ type: "result", id: raw.id, result }); };
    if (!parsed.success) { reply({ ok: false, error: { status: 400, code: "invalid_input", message: "Invalid artifact navigation." } }); return true; }
    const { sessionId, artifact } = parsed.data;
    const generation = lifetime.generation?.();
    void (async () => {
      try {
        const result = await read({ id: sessionId, artifact });
        if (lifetime.alive?.() === false) return;
        if (generation !== lifetime.generation?.()) { reply({ ok: false, error: { status: 409, code: "stale", message: "Core changed while opening the artifact. Open it again." } }); return; }
        if (!result.ok) { reply(result); return; }
        const value = ArtifactContent.safeParse(result.value);
        if (!value.success || value.data.artifact.sessionId !== sessionId || value.data.artifact.id !== artifact) {
          reply({ ok: false, error: { status: 404, code: "not_found", message: "This artifact is not available in this session." } }); return;
        }
        await open(value.data); reply({ ok: true, value: null });
      } catch { reply({ ok: false, error: { status: 503, code: "unavailable", message: "The artifact preview could not be opened." } }); }
    })();
    return true;
  };
}
