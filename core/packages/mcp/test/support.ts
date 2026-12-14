// Test support: a local Streamable HTTP MCP server (the SDK's server transport, stateless), and
// optionally a small OAuth authorization server in front of it (protected-resource metadata,
// authorization-server metadata, dynamic registration, PKCE S256, and a token endpoint). The
// "user" signs in by following the authorization URL, which redirects with a code.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";

export interface HttpFixture {
  readonly base: string;
  readonly mcpUrl: string;
  /** Tokens issued so far. */
  readonly issued: string[];
  /** Authorization headers the MCP endpoint saw. */
  readonly seenAuth: (string | undefined)[];
  /** Other headers the MCP endpoint saw (lower-case names). */
  readonly seenHeaders: Record<string, string | undefined>[];
  close(): Promise<void>;
}

const readBody = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

function mcpServer(): McpServer {
  const server = new McpServer({ name: "remote-fixture", version: "1.0.0" });
  server.registerTool("shout", { description: "Upper-case the text.", inputSchema: { text: z.string() } }, async ({ text }) => ({ content: [{ type: "text", text: text.toUpperCase() }] }));
  return server;
}

export async function startHttpFixture(options: { readonly oauth?: boolean } = {}): Promise<HttpFixture> {
  const issued: string[] = [];
  const seenAuth: (string | undefined)[] = [];
  const seenHeaders: Record<string, string | undefined>[] = [];
  const codes = new Map<string, { readonly challenge: string; readonly redirect: string }>();
  let base = "";
  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", base);
      if (url.pathname === "/mcp") {
        seenAuth.push(req.headers.authorization);
        seenHeaders.push({ "x-api-key": req.headers["x-api-key"] as string | undefined });
        if (options.oauth && !issued.some((token) => req.headers.authorization === `Bearer ${token}`)) {
          json(res, 401, { error: "invalid_token" }, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
          return;
        }
        const body = req.method === "POST" ? JSON.parse(await readBody(req)) : undefined;
        // Stateless (no session id generator): a server and transport per request.
        const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
        const mcp = mcpServer();
        res.on("close", () => {
          void transport.close();
          void mcp.close();
        });
        // The SDK's transports don't satisfy its `Transport` under exactOptionalPropertyTypes.
        await mcp.connect(transport as Transport);
        await transport.handleRequest(req, res, body);
        return;
      }
      if (!options.oauth) return json(res, 404, { error: "not_found" });
      switch (url.pathname) {
        case "/.well-known/oauth-protected-resource/mcp":
        case "/.well-known/oauth-protected-resource":
          return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
        case "/.well-known/oauth-authorization-server":
          return json(res, 200, {
            issuer: base,
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            registration_endpoint: `${base}/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
          });
        case "/register": {
          const metadata = JSON.parse(await readBody(req)) as Record<string, unknown>;
          return json(res, 201, { ...metadata, client_id: "fixture-client", client_id_issued_at: Math.floor(Date.now() / 1000) });
        }
        case "/authorize": {
          const redirect = url.searchParams.get("redirect_uri") ?? "";
          const code = randomBytes(8).toString("hex");
          codes.set(code, { challenge: url.searchParams.get("code_challenge") ?? "", redirect });
          const back = new URL(redirect);
          back.searchParams.set("code", code);
          back.searchParams.set("state", url.searchParams.get("state") ?? "");
          res.writeHead(302, { location: back.href });
          res.end();
          return;
        }
        case "/token": {
          const form = new URLSearchParams(await readBody(req));
          const pending = codes.get(form.get("code") ?? "");
          const verifier = form.get("code_verifier") ?? "";
          if (!pending || createHash("sha256").update(verifier).digest("base64url") !== pending.challenge || form.get("redirect_uri") !== pending.redirect) return json(res, 400, { error: "invalid_grant" });
          codes.delete(form.get("code") ?? "");
          const token = `fixture-access-${randomBytes(12).toString("hex")}`;
          issued.push(token);
          return json(res, 200, { access_token: token, token_type: "Bearer", expires_in: 3600, refresh_token: "fixture-refresh" });
        }
        default:
          return json(res, 404, { error: "not_found" });
      }
    })().catch((error: unknown) => {
      if (!res.headersSent) json(res, 500, { error: String(error) });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    mcpUrl: `${base}/mcp`,
    issued,
    seenAuth,
    seenHeaders,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
