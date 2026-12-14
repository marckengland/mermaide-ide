export async function boundedResponse(response: Response, limit: number): Promise<Buffer> {
  if (!response.body || Number(response.headers.get("content-length")) > limit) throw Error("Remote response exceeds its byte limit.");
  const reader = response.body.getReader(), chunks: Buffer[] = []; let total = 0;
  try { for (;;) { const part = await reader.read(); if (part.done) break; total += part.value.byteLength; if (total > limit) throw Error("Remote response exceeds its byte limit."); chunks.push(Buffer.from(part.value)); } }
  catch (error) { await reader.cancel(); throw error; } finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}
