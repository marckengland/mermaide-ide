import { request, type IncomingMessage } from "node:http";

const tokenPattern = /^[A-Za-z0-9_-]{43,512}$/;

/** Private Core transport: always direct IPv4 loopback, independently of proxy settings. */
export function coreRequest(input: { port: number; hostPort?:number; token: string; path: string; signal: AbortSignal; method?: string; body?: string; accept?: string; lastEventId?: string }): Promise<IncomingMessage> {
  if (input.hostPort!==undefined&&(!Number.isInteger(input.hostPort)||input.hostPort<1||input.hostPort>65535))return Promise.reject(new Error("Invalid Core authority port."));
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65_535 || !tokenPattern.test(input.token) || !input.path.startsWith("/") || input.path.includes("\r") || input.path.includes("\n")) return Promise.reject(new Error("Invalid local Core transport parameters."));
  return new Promise((resolve, reject) => {
    const connection = request({ hostname: "127.0.0.1", agent: false, port: input.port, path: input.path, method: input.method ?? "GET", signal: input.signal, headers: { host:"127.0.0.1:"+(input.hostPort??input.port),authorization: "Bearer " + input.token, ...(input.accept ? { accept: input.accept } : {}), ...(input.lastEventId ? { "last-event-id": input.lastEventId } : {}), ...(input.body !== undefined ? { "content-type": "application/json", "content-length": Buffer.byteLength(input.body) } : {}) } });
    const timer = setTimeout(() => connection.destroy(new Error("Local Core response headers timed out.")), 10_000);
    connection.once("response", (response) => { clearTimeout(timer); resolve(response); });
    connection.once("error", () => { clearTimeout(timer); reject(new Error(input.signal.aborted ? "Local Core request cancelled." : "The local Core connection failed.")); });
    connection.end(input.body);
  });
}

export function coreFetch(input: { port: number; hostPort?:number; token: string; signal: AbortSignal }): typeof globalThis.fetch {
  return async (target, options) => {
    const url = new URL(typeof target === "string" ? target : target instanceof URL ? target.href : target.url);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || Number(url.port || 80) !== input.port || url.username || url.password) throw new Error("Core credentials cannot be sent outside their loopback endpoint.");
    if (options?.body !== undefined && options.body !== null && typeof options.body !== "string") throw new Error("Unsupported Core request body.");
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(10_000), ...(options?.signal ? [options.signal] : [])]);
    const response = await coreRequest({ port: input.port,...(input.hostPort===undefined?{}:{hostPort:input.hostPort}), token: input.token, path: url.pathname + url.search, signal, method: options?.method ?? "GET", ...(typeof options?.body === "string" ? { body: options.body } : {}) });
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of response) { size += chunk.length; if (size > 8 * 1024 * 1024) { response.destroy(); throw new Error("The Core response exceeds the 8 MiB limit."); } chunks.push(Buffer.from(chunk)); }
    const headers = new Headers();
    for (const [key, value] of Object.entries(response.headers)) { if (Array.isArray(value)) for (const item of value) headers.append(key, item); else if (value !== undefined) headers.set(key, value); }
    const status = response.statusCode ?? 502;
    return new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers });
  };
}
