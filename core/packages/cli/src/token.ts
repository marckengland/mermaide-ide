import { createReadStream } from "node:fs";
import { TOKEN_PATTERN } from "@mermaide/protocol";
import { TOKEN_ENV } from "./args.ts";
export async function readCoreToken(input: { fd?: number; env: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal }): Promise<string> {
  const legacy = input.env[TOKEN_ENV] ?? ""; delete input.env[TOKEN_ENV];
  if (input.fd === undefined) {
    if (!legacy) throw new Error("Set " + TOKEN_ENV + " to a random token of at least 43 base64url characters. The IDE does this for you.");
    if (!TOKEN_PATTERN.test(legacy)) throw new Error("The Core token in " + TOKEN_ENV + " must be at least 43 base64url characters (256 bits).");
    return legacy;
  }
  if (!Number.isInteger(input.fd) || input.fd < 3 || input.fd > 32) throw new Error("The token descriptor must be between 3 and 32.");
  if (legacy) throw new Error("Choose the inherited token descriptor or the legacy environment input, not both.");
  input.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stream = createReadStream("", { fd: input.fd, autoClose: true, highWaterMark: 514 });
    let bytes = Buffer.alloc(0), done = false;
    const finish = (error?: Error) => {
      if (done) return; done = true; clearTimeout(timer); input.signal?.removeEventListener("abort", abort); stream.destroy();
      if (error) reject(error); else {
        const text = bytes.toString("utf8").replace(/\n$/, "");
        if (!TOKEN_PATTERN.test(text)) reject(new Error("The inherited descriptor did not contain one valid Core token.")); else resolve(text);
      }
    };
    const abort = () => finish(new Error("Token input cancelled."));
    const timer = setTimeout(() => finish(new Error("The inherited token descriptor timed out.")), input.timeoutMs ?? 5000);
    input.signal?.addEventListener("abort", abort, { once: true });
    stream.on("data", (chunk: Buffer | string) => { const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk; if (bytes.length + data.length > 513) finish(new Error("The inherited token input exceeds its size limit.")); else bytes = Buffer.concat([bytes, data]); });
    stream.once("error", () => finish(new Error("The inherited token descriptor is unavailable.")));
    stream.once("end", () => finish());
    if (input.signal?.aborted) abort();
  });
}
