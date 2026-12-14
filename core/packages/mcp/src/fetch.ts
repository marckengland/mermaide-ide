// The SDK's `fetch` for Streamable HTTP servers and their OAuth: every request, discovery and
// token calls included, goes through Egress (design: "Egress service"), so proxies, extra CAs,
// local-only mode, and the audit log (`mcp:<server>`) apply. The transport never falls back to the
// global fetch because it's always given this one.
import type { Egress } from "@mermaide/egress";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

export function egressFetch(egress: Pick<Egress, "fetch">, server: string): FetchLike {
  return async (input, init) => {
    const url = input instanceof URL ? input : new URL(String(input));
    const headers = new Headers(init?.headers);
    const raw = init?.body;
    let body: string | Uint8Array | undefined;
    if (raw === undefined || raw === null) body = undefined;
    else if (typeof raw === "string") body = raw;
    else if (raw instanceof URLSearchParams) {
      // A token request's form body: fetch would set its content type, so it's set here too.
      body = raw.toString();
      if (!headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    } else if (raw instanceof Uint8Array) body = raw;
    else if (raw instanceof ArrayBuffer) body = new Uint8Array(raw);
    else body = new Uint8Array(await new Response(raw).arrayBuffer());
    const { body: _body, headers: _headers, ...rest } = init ?? {};
    return egress.fetch(url, { ...rest, headers, ...(body === undefined ? {} : { body }), purpose: `mcp:${server}` });
  };
}
