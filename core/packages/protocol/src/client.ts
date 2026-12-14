import type { z } from "zod";
import { err, ok, type Result } from "./result.ts";
import { routes, type RouteDefinition, type RouteId, type Routes } from "./routes.ts";
import { ErrorResponse, type ErrorCode } from "./schemas.ts";

type ParamsOf<R> = [R] extends [{ params: z.ZodType }] ? { params: z.input<R["params"]> } : { params?: never };
type BodyOf<R> = [R] extends [{ body: z.ZodType }] ? { body: z.input<R["body"]> } : { body?: never };
type QueryOf<R> = [R] extends [{ query: z.ZodType }] ? { query: z.input<R["query"]> } : { query?: never };
type RequestFields<R> = ParamsOf<R> & BodyOf<R> & QueryOf<R>;
type Requests = { [K in RouteId]: RequestFields<Routes[K]> };
type Responses = { [K in RouteId]: z.output<Routes[K]["response"]> };
export type RequestOf<K extends RouteId> = Requests[K];
export type ResponseOf<K extends RouteId> = Responses[K];

export interface ClientError {
  readonly status: number;
  readonly code: ErrorCode | "network" | "invalid_response";
  readonly message: string;
}

export interface ClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetch?: typeof globalThis.fetch;
}

/** Fill `:name` segments of a path from params, URL-encoding each value. */
export function fillPath(path: string, params: Record<string, unknown> | undefined): string {
  return path.replace(/:([A-Za-z_]\w*)/g, (_match, name: string) => {
    const value = params?.[name];
    if (value === undefined) throw new Error(`Missing path parameter "${name}" for ${path}`);
    return encodeURIComponent(String(value));
  });
}

/** `?a=1&b=x` from the defined entries of `query`, or "" when there are none. */
export function queryString(query: Record<string, unknown> | undefined): string {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(query ?? {})) if (value !== undefined) search.set(name, String(value));
  const text = search.toString();
  return text ? `?${text}` : "";
}

/**
 * A typed client for the Core API, built from the same route definitions as the server.
 * Responses are validated against the protocol schemas, because the network is a boundary.
 */
export function createClient(options: ClientOptions): CoreClient {
  const doFetch = options.fetch ?? globalThis.fetch;
  const base = options.baseUrl.replace(/\/$/, "");

  async function call(id: RouteId, request: unknown): Promise<Result<unknown, ClientError>> {
    const definition: RouteDefinition = routes[id];
    const { params, body, query } = request as { params?: Record<string, unknown>; body?: unknown; query?: Record<string, unknown> };
    let response: Response;
    try {
      response = await doFetch(`${base}${fillPath(definition.path, params)}${queryString(query)}`, {
        method: definition.method,
        headers: {
          authorization: `Bearer ${options.token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      return err({ status: 0, code: "network", message: error instanceof Error ? error.message : String(error) });
    }

    const text = await response.text();
    let json: unknown;
    try {
      json = text === "" ? undefined : JSON.parse(text);
    } catch {
      return err({ status: response.status, code: "invalid_response", message: "response is not JSON" });
    }
    if (!response.ok) {
      const parsed = ErrorResponse.safeParse(json);
      return err({
        status: response.status,
        code: parsed.success ? parsed.data.error.code : "invalid_response",
        message: parsed.success ? parsed.data.error.message : `HTTP ${response.status}`,
      });
    }
    const parsed = definition.response.safeParse(json);
    if (!parsed.success) return err({ status: response.status, code: "invalid_response", message: parsed.error.message });
    return ok(parsed.data);
  }

  // Runtime validation uses the schema selected by id. Keep the public correlation at this
  // boundary, without instantiating every route's request and response inside the transport.
  return { call: call as CoreClient["call"] };
}

export interface CoreClient {
  call<K extends RouteId>(id: K, request: NoInfer<RequestOf<K>>): Promise<Result<ResponseOf<K>, ClientError>>;
}
