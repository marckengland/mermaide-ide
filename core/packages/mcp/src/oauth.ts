// OAuth for remote MCP servers (R6.4), as the SDK's `OAuthClientProvider`. The SDK runs the flow
// (discovery, dynamic client registration, PKCE, token refresh) through the Egress-backed fetch;
// this provider keeps what it must remember in the OS keychain, never on disk: the tokens, the
// registered client, and the PKCE verifier, as one entry `mcp:<server>:oauth`, tied to the
// server's URL (tokens for an old URL aren't sent to a new one).
//
// When the server needs the user to sign in, `redirectToAuthorization` hands the URL to the
// manager, which shows the server as needing auth; the IDE opens it, and the redirect's code comes
// back through `McpManager.finishAuth`.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthClientInformationFullSchema, OAuthTokensSchema, type OAuthClientInformationMixed, type OAuthClientMetadata, type OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { z } from "zod";

/** The keychain as the provider uses it (`@mermaide/keychain`'s `Keychain`). */
export interface SecretStore {
  get(name: string): Promise<{ readonly ok: true; readonly value: string | undefined } | { readonly ok: false; readonly error: { readonly message: string } }>;
  set(name: string, value: string): Promise<{ readonly ok: true; readonly value?: void } | { readonly ok: false; readonly error: { readonly message: string } }>;
  delete(name: string): Promise<{ readonly ok: true; readonly value: boolean } | { readonly ok: false; readonly error: { readonly message: string } }>;
}

export const oauthSecretName = (server: string): string => `mcp:${server}:oauth`;

const Stored = z.object({
  url: z.string(),
  tokens: z.unknown().optional(),
  client: z.unknown().optional(),
  verifier: z.string().optional(),
});
type Stored = z.infer<typeof Stored>;

export class OAuthStoreError extends Error {
  override readonly name = "OAuthStoreError";
}

export interface KeychainOAuthOptions {
  readonly server: string;
  readonly url: URL;
  readonly keychain: SecretStore;
  /** Where the authorization server sends the user back: the Core's callback route. Undefined until the Core listens. */
  readonly redirectUrl: () => string | undefined;
  /** The user must sign in: open this URL. */
  readonly onAuthorize: (url: URL) => void;
  readonly clientName?: string;
  readonly clock?: () => number;
}

/** How long a sign-in's `state` stays good: past it, the redirect is refused and the user starts again. */
export const SIGN_IN_TTL_MS = 15 * 60_000;

export class KeychainOAuthProvider implements OAuthClientProvider {
  readonly #options: KeychainOAuthOptions;
  readonly #name: string;
  /** The `state` of the sign-in in progress, checked when the code comes back. */
  #state: string | undefined;
  #stateAt = 0;
  /** The entry as last read or written: the SDK asks for tokens on every request, and the OS keychain is read once. */
  #cache: { readonly value: Stored | undefined } | undefined;

  constructor(options: KeychainOAuthOptions) {
    this.#options = options;
    this.#name = oauthSecretName(options.server);
  }

  get redirectUrl(): string | undefined {
    return this.#options.redirectUrl();
  }

  get clientMetadata(): OAuthClientMetadata {
    const redirect = this.redirectUrl;
    return {
      client_name: this.#options.clientName ?? "Mermaide",
      redirect_uris: redirect ? [redirect] : [],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  /** The state of the sign-in in progress, if any (and not older than `SIGN_IN_TTL_MS`). */
  get pendingState(): string | undefined {
    if (this.#state && (this.#options.clock ?? Date.now)() - this.#stateAt > SIGN_IN_TTL_MS) this.#state = undefined;
    return this.#state;
  }

  /**
   * Whether `candidate` is the pending sign-in's state; if it is, it's used up, so the same
   * redirect can't finish a sign-in twice. Compared in constant time.
   */
  takeState(candidate: string): boolean {
    const pending = this.pendingState;
    if (pending === undefined) return false;
    const digest = (value: string) => createHash("sha256").update(value).digest();
    if (!timingSafeEqual(digest(pending), digest(candidate))) return false;
    this.#state = undefined;
    return true;
  }

  state(): string {
    this.#state = randomBytes(24).toString("base64url");
    this.#stateAt = (this.#options.clock ?? Date.now)();
    return this.#state;
  }

  async #read(): Promise<Stored | undefined> {
    if (this.#cache) return this.#cache.value;
    const value = await this.#load();
    this.#cache = { value };
    return value;
  }

  async #load(): Promise<Stored | undefined> {
    const found = await this.#options.keychain.get(this.#name);
    if (!found.ok) throw new OAuthStoreError(`The keychain can't be read for ${this.#options.server}'s sign-in (${found.error.message}).`);
    if (found.value === undefined) return undefined;
    let json: unknown;
    try {
      json = JSON.parse(found.value);
    } catch {
      return undefined;
    }
    const parsed = Stored.safeParse(json);
    // Credentials for another URL belong to another server: start over.
    return parsed.success && parsed.data.url === this.#options.url.href ? parsed.data : undefined;
  }

  async #update(change: (current: Stored) => Stored): Promise<void> {
    const next = change((await this.#read()) ?? { url: this.#options.url.href });
    const saved = await this.#options.keychain.set(this.#name, JSON.stringify(next));
    if (!saved.ok) throw new OAuthStoreError(`The keychain can't save ${this.#options.server}'s sign-in (${saved.error.message}).`);
    this.#cache = { value: next };
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    const parsed = OAuthClientInformationFullSchema.safeParse((await this.#read())?.client);
    return parsed.success ? parsed.data : undefined;
  }

  async saveClientInformation(client: OAuthClientInformationMixed): Promise<void> {
    await this.#update((current) => ({ ...current, client }));
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    const parsed = OAuthTokensSchema.safeParse((await this.#read())?.tokens);
    return parsed.success ? parsed.data : undefined;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.#update(({ verifier: _verifier, ...current }) => ({ ...current, tokens }));
    this.#state = undefined;
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    this.#options.onAuthorize(authorizationUrl);
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await this.#update((current) => ({ ...current, verifier: codeVerifier }));
  }

  async codeVerifier(): Promise<string> {
    const verifier = (await this.#read())?.verifier;
    if (!verifier) throw new OAuthStoreError(`There's no sign-in in progress for ${this.#options.server}.`);
    return verifier;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "all") {
      const removed = await this.#options.keychain.delete(this.#name);
      if (!removed.ok) throw new OAuthStoreError(`The keychain can't remove ${this.#options.server}'s sign-in (${removed.error.message}).`);
      this.#cache = { value: undefined };
      return;
    }
    if (scope === "discovery") return;
    const field = scope === "client" ? "client" : scope === "tokens" ? "tokens" : "verifier";
    await this.#update((current) => {
      const { [field]: _dropped, ...rest } = current;
      return { ...rest, url: current.url };
    });
  }
}
