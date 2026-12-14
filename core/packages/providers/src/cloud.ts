import { z } from "zod";

/**
 * AWS Bedrock credentials: a region plus either a Bedrock API key (bearer token) or an access
 * key pair for SigV4. Settings stores them as JSON under `provider:amazon-bedrock`; otherwise
 * they come from the standard AWS environment variables.
 */
export type BedrockAuth =
  | { readonly kind: "api_key"; readonly region: string; readonly apiKey: string }
  | { readonly kind: "sigv4"; readonly region: string; readonly accessKeyId: string; readonly secretAccessKey: string; readonly sessionToken?: string };

const region = z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d+$/, "an AWS region, for example us-east-1");
const nonEmpty = z.string().trim().min(1);
const StoredBedrock = z.union([
  z.object({ region, apiKey: nonEmpty }).strict(),
  z.object({ region, accessKeyId: nonEmpty, secretAccessKey: nonEmpty, sessionToken: nonEmpty.optional() }).strict(),
]);

export type BedrockCredentialResult = { readonly ok: true; readonly auth: BedrockAuth | undefined } | { readonly ok: false; readonly message: string };

/**
 * Parse the stored JSON, else read the environment. Only the variables named here are read, and
 * only from `env` (the factory's environment), so a stray variable in the Core's own process
 * can't switch the credentials behind the user's back.
 */
export function bedrockCredentials(stored: string | undefined, env: NodeJS.ProcessEnv): BedrockCredentialResult {
  if (stored) {
    let json: unknown;
    try {
      json = JSON.parse(stored);
    } catch {
      return { ok: false, message: "The stored AWS Bedrock credentials (provider:amazon-bedrock) aren't valid JSON." };
    }
    const parsed = StoredBedrock.safeParse(json);
    if (!parsed.success) return { ok: false, message: "The stored AWS Bedrock credentials (provider:amazon-bedrock) need a region and either apiKey, or accessKeyId and secretAccessKey." };
    const value = parsed.data;
    return { ok: true, auth: "apiKey" in value ? { kind: "api_key", region: value.region, apiKey: value.apiKey } : { kind: "sigv4", region: value.region, accessKeyId: value.accessKeyId, secretAccessKey: value.secretAccessKey, ...(value.sessionToken ? { sessionToken: value.sessionToken } : {}) } };
  }
  const envRegion = env.AWS_REGION || env.AWS_DEFAULT_REGION;
  const bearer = env.AWS_BEARER_TOKEN_BEDROCK?.trim();
  const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
  if (!bearer && !(accessKeyId && secretAccessKey)) return { ok: true, auth: undefined };
  if (!envRegion || !region.safeParse(envRegion).success) return { ok: false, message: "AWS Bedrock credentials are set, but AWS_REGION isn't (or isn't a region)." };
  if (bearer) return { ok: true, auth: { kind: "api_key", region: envRegion, apiKey: bearer } };
  const sessionToken = env.AWS_SESSION_TOKEN?.trim();
  return { ok: true, auth: { kind: "sigv4", region: envRegion, accessKeyId: accessKeyId ?? "", secretAccessKey: secretAccessKey ?? "", ...(sessionToken ? { sessionToken } : {}) } };
}

/** Bedrock's runtime endpoint for a region, unless the catalog overrides it. */
export function bedrockBaseUrl(auth: Pick<BedrockAuth, "region">, api: string | undefined): string {
  return api ?? `https://bedrock-runtime.${auth.region}.amazonaws.com`;
}

/**
 * The Azure OpenAI resource URL: the catalog's `api` (set per user in models.yaml), or
 * `https://<AZURE_RESOURCE_NAME>.openai.azure.com/openai`. Undefined when neither is set.
 */
export function azureBaseUrl(api: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (api) return api.replace(/\/+$/, "");
  const name = env.AZURE_RESOURCE_NAME?.trim();
  return name && /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(name) ? `https://${name}.openai.azure.com/openai` : undefined;
}

/** Where the Azure SDK sends a path: the same rules as `@ai-sdk/azure`'s URL builder (v1 API). */
export function azureUrl(base: string, path: string): string {
  const url = new URL(base);
  const host = url.hostname;
  const azureHost = host.endsWith(".openai.azure.com") || host.endsWith(".services.ai.azure.com") || host.endsWith(".cognitiveservices.azure.com");
  const pathname = url.pathname.replace(/\/+$/, "");
  const versioned = azureHost && pathname.toLowerCase().endsWith("/openai/v1");
  const foundry = host.endsWith(".services.ai.azure.com") && pathname.startsWith("/api/projects/");
  const full = new URL(`${base}${azureHost && !versioned ? "/v1" : ""}${path}`);
  if (azureHost && !versioned && !foundry) full.searchParams.set("api-version", "v1");
  return full.toString();
}
