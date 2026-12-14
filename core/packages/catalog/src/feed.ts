import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Egress } from "@mermaide/egress";
import { CatalogLayer } from "./schema.ts";

/** Check an Ed25519 signature (base64) over the exact feed bytes against any trusted key. */
export function verifyFeed(bytes: Uint8Array, signatureBase64: string, trustedKeys: readonly KeyObject[]): boolean {
  let signature: Buffer;
  try {
    signature = Buffer.from(signatureBase64.trim(), "base64");
  } catch {
    return false;
  }
  if (signature.length !== 64) return false;
  return trustedKeys.some((key) => {
    try {
      return verify(null, bytes, key, signature);
    } catch {
      return false;
    }
  });
}

export const loadTrustedKeys = (pems: readonly string[]): KeyObject[] =>
  pems.map((pem) => {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== "ed25519") throw new Error("Catalog feed keys must be Ed25519");
    return key;
  });

export const FEED_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type FeedResult =
  | { readonly status: "updated"; readonly layer: CatalogLayer }
  | { readonly status: "skipped"; readonly reason: "local_only" | "no_trusted_key" | "not_due" | "disabled" }
  | { readonly status: "failed"; readonly reason: string };

export interface FeedOptions {
  readonly egress: Egress;
  /** `https://…/catalog.json`; the signature is at the same URL plus `.sig`. Empty disables the feed. */
  readonly url: string;
  readonly trustedKeys: readonly KeyObject[];
  /** Holds feed.json, feed.json.sig, and last-check.json. */
  readonly cacheDir: string;
  readonly clock?: () => number;
}

/** The last verified feed, if one was downloaded before. It's verified again on every read. */
export function readCachedFeed(options: Pick<FeedOptions, "cacheDir" | "trustedKeys">): CatalogLayer | undefined {
  try {
    const bytes = readFileSync(join(options.cacheDir, "feed.json"));
    const signature = readFileSync(join(options.cacheDir, "feed.json.sig"), "utf8");
    if (!verifyFeed(bytes, signature, options.trustedKeys)) return undefined;
    const parsed = CatalogLayer.safeParse(JSON.parse(bytes.toString("utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function writeAtomic(path: string, data: string | Uint8Array): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, data, { mode: 0o600 });
  renameSync(temp, path);
}

/**
 * Download the signed catalog feed, at most once a day (design: "Updates"). Skipped in
 * local-only mode and when no trusted key is configured. The request carries no user data:
 * no session, no credentials, no query string. A feed that fails its signature is discarded.
 */
export async function refreshFeed(options: FeedOptions & { readonly force?: boolean }): Promise<FeedResult> {
  const clock = options.clock ?? Date.now;
  if (!options.url) return { status: "skipped", reason: "disabled" };
  if (options.egress.localOnly) return { status: "skipped", reason: "local_only" };
  if (options.trustedKeys.length === 0) return { status: "skipped", reason: "no_trusted_key" };
  mkdirSync(options.cacheDir, { recursive: true, mode: 0o700 });
  const lastCheckPath = join(options.cacheDir, "last-check.json");
  if (!options.force) {
    try {
      const last = JSON.parse(readFileSync(lastCheckPath, "utf8")) as { at?: unknown };
      if (typeof last.at === "number" && clock() - last.at < FEED_INTERVAL_MS) return { status: "skipped", reason: "not_due" };
    } catch {
      // Never checked.
    }
  }
  writeAtomic(lastCheckPath, JSON.stringify({ at: clock() }));
  try {
    const signal = AbortSignal.timeout(30_000);
    const [feed, signature] = await Promise.all([
      options.egress.fetch(options.url, { purpose: "catalog", signal, headers: { accept: "application/json" } }),
      options.egress.fetch(`${options.url}.sig`, { purpose: "catalog", signal }),
    ]);
    if (!feed.ok || !signature.ok) return { status: "failed", reason: `HTTP ${feed.status} / ${signature.status}` };
    const bytes = new Uint8Array(await feed.arrayBuffer());
    const sig = await signature.text();
    if (!verifyFeed(bytes, sig, options.trustedKeys)) return { status: "failed", reason: "the feed's signature doesn't match a trusted key" };
    const parsed = CatalogLayer.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
    if (!parsed.success) return { status: "failed", reason: `the feed isn't a valid catalog: ${parsed.error.issues[0]?.message ?? ""}` };
    writeAtomic(join(options.cacheDir, "feed.json"), bytes);
    writeAtomic(join(options.cacheDir, "feed.json.sig"), sig);
    return { status: "updated", layer: parsed.data };
  } catch (error) {
    return { status: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}
