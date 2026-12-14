import { createHash, randomUUID } from "node:crypto";
import { crc32 } from "node:zlib";
import { Artifact, ArtifactContent, SaveArtifact, MAX_ARTIFACT_TEXT_BYTES, MAX_ARTIFACT_IMAGE_BYTES, type SessionId } from "@mermaide/protocol";
import type { Db } from "./database.ts";

export class ArtifactError extends Error {
  readonly code: "not_found" | "conflict" | "invalid_input";
  constructor(code: ArtifactError["code"], message: string) { super(message); this.code = code; }
}
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
/** Validate a complete bounded PNG without decompressing or running user content. */
function png(source: string): Buffer {
  if (source.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(source)) throw new ArtifactError("invalid_input", "Images require canonical PNG base64.");
  const bytes = Buffer.from(source, "base64");
  if (bytes.length > MAX_ARTIFACT_IMAGE_BYTES || bytes.length < 45 || bytes.toString("base64") !== source || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new ArtifactError("invalid_input", "Image is not a bounded PNG.");
  let offset = 8, chunks = 0, data = false, ended = false;
  while (offset < bytes.length) {
    if (++chunks > 10_000 || offset + 12 > bytes.length) throw new ArtifactError("invalid_input", "PNG chunks exceed their limit.");
    const size = bytes.readUInt32BE(offset), end = offset + 12 + size;
    if (end > bytes.length || crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) throw new ArtifactError("invalid_input", "PNG image chunks are malformed.");
    const kind = bytes.toString("ascii", offset + 4, offset + 8);
    if (chunks === 1) {
      if (kind !== "IHDR" || size !== 13) throw new ArtifactError("invalid_input", "PNG image header is missing.");
      const width = bytes.readUInt32BE(offset + 8), height = bytes.readUInt32BE(offset + 12);
      if (!width || !height || width > 8192 || height > 8192 || width * height > 16_777_216) throw new ArtifactError("invalid_input", "PNG image dimensions exceed the limit.");
    } else if (kind === "IHDR") throw new ArtifactError("invalid_input", "PNG has duplicate image headers.");
    if (kind === "acTL") throw new ArtifactError("invalid_input", "Animated PNG images are not supported.");
    if (kind === "IDAT") data = true;
    if (kind === "IEND") { ended = size === 0 && end === bytes.length; break; }
    offset = end;
  }
  if (!data || !ended) throw new ArtifactError("invalid_input", "PNG image is incomplete.");
  return bytes;
}

export interface ArtifactStore {
  save(sessionId: SessionId, input: SaveArtifact): Artifact;
  list(sessionId: SessionId): Artifact[];
  get(sessionId: SessionId, id: string): ArtifactContent | undefined;
  ids(sessionId: SessionId): string[];
}
export function createArtifactStore(db: Db, options: { redact: (text: string) => string; now?: () => string }): ArtifactStore {
  const exists = db.prepare("SELECT id FROM sessions WHERE id = ?"), owner = db.prepare("SELECT id FROM turns WHERE id = ? AND session_id = ?"),
    read = db.prepare("SELECT data FROM artifacts WHERE session_id = ? AND id = ?"), listing = db.prepare("SELECT json_extract(data, '$.artifact') AS metadata FROM artifacts WHERE session_id = ? ORDER BY created_at, id"),
    prior = db.prepare("SELECT fingerprint, data FROM artifacts WHERE session_id = ? AND operation_key = ?"),
    totals = db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(bytes),0) AS bytes FROM artifacts WHERE session_id = ?"),
    insert = db.prepare("INSERT INTO artifacts (id,session_id,turn_id,operation_key,fingerprint,bytes,data,created_at) VALUES (@id,@sessionId,@turnId,@operationKey,@fingerprint,@bytes,@data,@createdAt)");
  const requireSession = (id: SessionId) => { if (!exists.get(id)) throw new ArtifactError("not_found", "No such artifact session in this workspace."); };
  const decode = (row: unknown): ArtifactContent | undefined => {
    if (!row) return undefined;
    const value = ArtifactContent.parse(JSON.parse((row as { data: string }).data));
    return { artifact: { ...value.artifact, title: options.redact(value.artifact.title) }, content: value.artifact.kind === "image" ? value.content : options.redact(value.content) };
  };
  const save = db.transaction((sessionId: SessionId, input: SaveArtifact): Artifact => {
    const request = SaveArtifact.parse(input); requireSession(sessionId);
    if (request.turnId && !owner.get(request.turnId, sessionId)) throw new ArtifactError("not_found", "The artifact turn does not belong to this session.");
    const fingerprint = hash(JSON.stringify({ kind: request.kind, title: request.title, content: request.content, language: request.language ?? null, turnId: request.turnId ?? null }));
    const previous = prior.get(sessionId, request.operationKey) as { fingerprint: string; data: string } | undefined;
    if (previous) { if (previous.fingerprint !== fingerprint) throw new ArtifactError("conflict", "Artifact operation identity was used for different content."); return decode(previous)!.artifact; }
    const content = request.kind === "image" ? request.content : options.redact(request.content), bytes = request.kind === "image" ? png(content) : Buffer.from(content);
    if (request.kind !== "image" && bytes.length > MAX_ARTIFACT_TEXT_BYTES) throw new ArtifactError("invalid_input", "Artifact text exceeds its byte limit.");
    const quota = totals.get(sessionId) as { count: number; bytes: number };
    if (quota.count >= 100 || quota.bytes + bytes.length > 32 * 1024 * 1024) throw new ArtifactError("conflict", "Session artifact quota limit reached.");
    const artifact = Artifact.parse({ id: "art_" + randomUUID().replaceAll("-", ""), sessionId, turnId: request.turnId ?? null, kind: request.kind, title: options.redact(request.title), language: request.kind === "code" ? request.language ?? "text" : null, mediaType: { document: "text/markdown", diagram: "text/vnd.mermaid", code: "text/plain", image: "image/png" }[request.kind], bytes: bytes.length, sha256: hash(bytes), createdAt: options.now?.() ?? new Date().toISOString() });
    insert.run({ ...artifact, operationKey: request.operationKey, fingerprint, data: JSON.stringify({ artifact, content }) }); return artifact;
  });
  return {
    save,
    list: sessionId => { requireSession(sessionId); return (listing.all(sessionId) as { metadata: string }[]).map(row => { const artifact = Artifact.parse(JSON.parse(row.metadata)); return { ...artifact, title: options.redact(artifact.title) }; }); },
    get: (sessionId, id) => { requireSession(sessionId); return decode(read.get(sessionId, id)); },
    ids: sessionId => { requireSession(sessionId); return (db.prepare("SELECT id FROM artifacts WHERE session_id = ? ORDER BY created_at, id").all(sessionId) as { id: string }[]).map(row => row.id); },
  };
}
