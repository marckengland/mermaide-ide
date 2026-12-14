import { createHash, timingSafeEqual } from "node:crypto";
import { TOKEN_PATTERN } from "@mermaide/protocol";

// Defined in the protocol, so the Core's entry point checks the token before loading the server.
export { TOKEN_PATTERN };

export const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

export type Rejection =
  | { readonly kind: "host"; readonly status: 403; readonly message: string }
  | { readonly kind: "origin"; readonly status: 403; readonly message: string }
  | { readonly kind: "token"; readonly status: 401; readonly message: string };

export interface RequestGuardOptions {
  readonly token: string;
  /** Exact `Origin` values that may call the Core. Empty by default: only clients that send no Origin. */
  readonly allowedOrigins?: readonly string[];
}

/**
 * Checks every request, in this order:
 * 1. `Host` must be exactly `127.0.0.1:<port>`. This blocks DNS rebinding, where a web page
 *    points its own hostname at 127.0.0.1.
 * 2. `Origin`, when present, must be allowlisted. Browsers send it on cross-site requests
 *    (including CORS preflights), so this blocks web pages. The server never sends CORS headers.
 * 3. `Authorization: Bearer <token>`, compared in constant time.
 */
export function createRequestGuard(options: RequestGuardOptions) {
  if (!TOKEN_PATTERN.test(options.token)) throw new Error("The Core token must be at least 43 base64url characters (256 bits)");
  // Hashing first gives equal-length buffers, so timingSafeEqual never throws and the
  // comparison time doesn't depend on how much of the token matched.
  const expected = createHash("sha256").update(options.token).digest();
  const allowedOrigins = new Set(options.allowedOrigins ?? []);

  /**
   * `tokenless` is for the browser routes (`BROWSER_PATHS`) only: the browser can't send the
   * token, so Host and Origin are checked and the route checks its own single-use value.
   */
  return (request: { readonly host: string | undefined; readonly origin: string | undefined; readonly authorization: string | undefined }, port: number, options: { readonly tokenless?: boolean } = {}): Rejection | undefined => {
    if (request.host !== `127.0.0.1:${port}`) return { kind: "host", status: 403, message: "Host not allowed" };
    if (request.origin !== undefined && !allowedOrigins.has(request.origin)) return { kind: "origin", status: 403, message: "Origin not allowed" };
    if (options.tokenless) return undefined;
    // The auth scheme is case-insensitive (RFC 9110 §11.1); the token isn't.
    const match = /^Bearer ([^\s]+)$/i.exec(request.authorization ?? "");
    const presented = createHash("sha256")
      .update(match?.[1] ?? "")
      .digest();
    if (!match || !timingSafeEqual(presented, expected)) return { kind: "token", status: 401, message: "Missing or wrong token" };
    return undefined;
  };
}
