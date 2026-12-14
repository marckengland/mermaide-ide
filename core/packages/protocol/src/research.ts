import { z } from "zod";
import { SessionId, TurnId } from "./schemas.ts";

export const ResearchUrl = z.string().max(4096).refine(value => {
  try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password; } catch { return false; }
}, "Use an HTTP or HTTPS URL without credentials.");
const SecretRef = z.string().regex(/^\$env:[A-Za-z_][A-Za-z0-9_]{0,127}$/);
export const ResearchSettings = z.object({
  version: z.literal(1),
  search: z.discriminatedUnion("provider", [
    z.object({ provider: z.literal("disabled") }).strict(),
    z.object({ provider: z.literal("brave"), apiKey: SecretRef }).strict(),
    z.object({ provider: z.literal("exa"), apiKey: SecretRef }).strict(),
    z.object({ provider: z.literal("searxng"), endpoint: ResearchUrl }).strict(),
  ]).default({ provider: "disabled" }),
  rendering: z.discriminatedUnion("enabled", [
    z.object({ enabled: z.literal(false) }).strict(),
    z.object({ enabled: z.literal(true), executablePath: z.string().min(1).max(4096).refine(value => value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value), "Use an absolute browser path.") }).strict(),
  ]).default({ enabled: false }),
}).strict();
export type ResearchSettings = z.infer<typeof ResearchSettings>;
export const ResearchSourceInput = z.object({ url: ResearchUrl, title: z.string().max(300), kind: z.enum(["page", "search"]) }).strict();
export type ResearchSourceInput = z.infer<typeof ResearchSourceInput>;
export const ResearchSource = ResearchSourceInput.extend({ sessionId: SessionId, turnId: TurnId, fetchedAt: z.iso.datetime() }).strict();
export type ResearchSource = z.infer<typeof ResearchSource>;
export const ResearchSources = z.object({ sources: z.array(ResearchSource).max(1000) }).strict();

/** URLs are display metadata, never a credential channel. Drop common signed-query fields. */
export function researchSourceUrl(value: string, redact: (text: string) => string = text => text): string {
  const url = new URL(ResearchUrl.parse(value));
  url.hash = "";
  const containsSecret = (value: string): boolean => {
    let current = value;
    for (let depth = 0; depth < 8; depth++) {
      if (redact(current) !== current) return true;
      const decoded = new URLSearchParams("value=" + current.replaceAll("+", "%2B")).get("value")!;
      if (decoded === current) return false; current = decoded;
    }
    return true; // Do not preserve excessively nested URL encodings.
  };
  if (containsSecret(url.hostname)) throw new Error("A source URL contains a secret in its host and cannot be displayed.");
  if (containsSecret(url.pathname)) url.pathname = "/[redacted]";
  for (const [key, entry] of [...url.searchParams]) if (/token|api.?key|password|secret|signature|credential|authorization/i.test(key) || containsSecret(key) || containsSecret(entry)) url.searchParams.delete(key);
  return url.href;
}
