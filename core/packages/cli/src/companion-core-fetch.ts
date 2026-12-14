/** Bounded authenticated loopback API adapter; phone actions cannot select an origin. */
export function companionCoreFetch(origin: string, parent: AbortSignal, fetcher: typeof fetch = fetch): typeof fetch {
  const unavailable = () => new Error("Companion Core response is unavailable.");
  return async (input, init) => {
    const signal = AbortSignal.any([parent, ...(init?.signal ? [init.signal] : []), AbortSignal.timeout(5000)]);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.origin !== origin || url.username || url.password || signal.aborted) throw unavailable();
      const response = await fetcher(url, { ...init, signal, redirect: "error" });
      if (response.redirected || response.url && new URL(response.url).origin !== origin || Number(response.headers.get("content-length") ?? 0) > 65_536) { await response.body?.cancel(); throw unavailable(); }
      if (response.status === 204) return new Response(null, { status: 204 });
      if (!response.body) throw unavailable();
      reader = response.body.getReader();
      const chunks: Uint8Array[] = []; let length = 0;
      for (;;) {
        const part = await reader.read(); if (part.done) break;
        length += part.value.byteLength;
        if (length > 65_536 || signal.aborted) { await reader.cancel(); throw unavailable(); }
        chunks.push(part.value);
      }
      const body = new Uint8Array(length); let offset = 0;
      for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
      return new Response(body, { status: response.status, headers: { "content-type": "application/json" } });
    } catch { throw unavailable(); }
    finally { reader?.releaseLock(); }
  };
}
