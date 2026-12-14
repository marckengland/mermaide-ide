import { z } from "zod";
import { BROWSER_PATHS, routes, STREAM_PATHS, type RouteDefinition } from "./routes.ts";
import { ErrorResponse, EventEnvelope, PROTOCOL_VERSION, StreamReset } from "./schemas.ts";

type JsonSchema = Record<string, unknown>;

const toSchema = (schema: z.ZodType, io: "input" | "output"): JsonSchema => {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, {
    target: "draft-2020-12", io, unrepresentable: "any",
    // Keep route schemas inline while preserving descriptive metadata.
    metadata: z.registry(),
    override: ({ zodSchema, jsonSchema }) => {
      const { id: _id, ...metadata } = z.globalRegistry.get(zodSchema) ?? {};
      Object.assign(jsonSchema, metadata);
    },
  }) as JsonSchema;
  return rest;
};

/** `/v1/sessions/:id` → `/v1/sessions/{id}` */
export const toOpenApiPath = (path: string): string => path.replace(/:([A-Za-z_]\w*)/g, "{$1}");

function operation(id: string, definition: RouteDefinition): JsonSchema {
  const parameters: JsonSchema[] = [];
  if (definition.params) {
    const shape = toSchema(definition.params, "input") as { properties?: Record<string, JsonSchema> };
    for (const [name, schema] of Object.entries(shape.properties ?? {})) {
      parameters.push({ name, in: "path", required: true, schema });
    }
  }
  if (definition.query) {
    const shape = toSchema(definition.query, "input") as { properties?: Record<string, JsonSchema>; required?: string[] };
    for (const [name, schema] of Object.entries(shape.properties ?? {})) {
      parameters.push({ name, in: "query", required: shape.required?.includes(name) ?? false, schema });
    }
  }
  const errorContent = { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } };
  const op: JsonSchema = {
    operationId: id,
    summary: definition.summary,
    security: [{ bearer: [] }],
    responses: {
      [String(definition.successStatus)]: {
        description: "Success",
        content: { "application/json": { schema: toSchema(definition.response, "output") } },
      },
      "400": { description: "Invalid request", content: errorContent },
      "401": { description: "Missing or wrong token", content: errorContent },
      "403": { description: "Host or Origin not allowed", content: errorContent },
      "404": { description: "Not found", content: errorContent },
      "409": { description: "The request conflicts with the current state", content: errorContent },
      "423": { description: "The OS keychain is locked; unlock it and retry", content: errorContent },
      "429": { description: "The session's queue is full", content: errorContent },
      "503": { description: "A required service (for example a model provider) isn't available", content: errorContent },
    },
  };
  if (parameters.length > 0) op.parameters = parameters;
  if (definition.body) {
    op.requestBody = { required: true, content: { "application/json": { schema: toSchema(definition.body, "input") } } };
  }
  return op;
}

/** Build the OpenAPI 3.1 document for the Core API from the route definitions. */
export function buildOpenApiDocument(version: string): JsonSchema {
  const paths: Record<string, Record<string, JsonSchema>> = {};
  for (const [id, definition] of Object.entries(routes) as [string, RouteDefinition][]) {
    const path = toOpenApiPath(definition.path);
    paths[path] ??= {};
    paths[path][definition.method.toLowerCase()] = operation(id, definition);
  }
  paths[STREAM_PATHS.events] = {
    get: {
      operationId: "events",
      summary:
        "Server-sent events. Each id is `<epoch>-<seq>`. Send Last-Event-ID to resume: the Core replays what its buffer still holds, or sends a `server.reset` event (a StreamReset) when it can't, and the client refetches its snapshots.",
      security: [{ bearer: [] }],
      responses: {
        "200": {
          description: "An SSE stream of EventEnvelope objects",
          content: { "text/event-stream": { schema: toSchema(EventEnvelope, "output") } },
        },
      },
    },
  };
  paths[STREAM_PATHS.openapi] = {
    get: {
      operationId: "openapi",
      summary: "This OpenAPI document.",
      security: [{ bearer: [] }],
      responses: { "200": { description: "OpenAPI 3.1 document", content: { "application/json": {} } } },
    },
  };
  paths[BROWSER_PATHS.mcpOAuthCallback] = {
    get: {
      operationId: "mcpOAuthCallback",
      summary:
        "Where an MCP server's authorization server sends the browser back after sign-in (OAuth redirect_uri). No bearer token: the browser can't send it. Host and Origin are checked, and `state` must be the pending sign-in's, which works once. Answers a small HTML page with no secrets in it.",
      security: [],
      parameters: [
        { name: "state", in: "query", required: true, schema: { type: "string" } },
        { name: "code", in: "query", required: false, schema: { type: "string" } },
        { name: "error", in: "query", required: false, schema: { type: "string" } },
      ],
      responses: {
        "200": { description: "Signed in", content: { "text/html": {} } },
        "400": { description: "The state is unknown, used, or expired, or the sign-in was refused", content: { "text/html": {} } },
        "502": { description: "The authorization server didn't exchange the code", content: { "text/html": {} } },
      },
    },
  };
  return {
    openapi: "3.1.0",
    info: { title: "Mermaide Core API", version, "x-protocol": PROTOCOL_VERSION },
    servers: [{ url: "http://127.0.0.1:{port}", variables: { port: { default: "0" } } }],
    paths,
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      schemas: { ErrorResponse: toSchema(ErrorResponse, "output"), StreamReset: toSchema(StreamReset, "output") },
    },
  };
}
