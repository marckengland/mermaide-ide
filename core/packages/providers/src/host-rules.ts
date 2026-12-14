// Copyright 2025 OpenAI
// SPDX-License-Identifier: Apache-2.0
// Ported from: openinterpreter/openinterpreter@89e7a862435645cfe0209ab4e18199c832629261 codex-rs/chat-wire-compat/src/client.rs
//
// Modified by the Mermaide contributors: `sanitize_chat_body_for_provider` and
// `cap_chat_token_limits`, translated from Rust to TypeScript and turned into data (a list of
// per-host rules) as best-of A2 asks. Open Interpreter is a fork of OpenAI Codex (Apache-2.0);
// see core/licenses/openai-codex.NOTICE. Taken as-is: DeepSeek's `developer` → `user` role
// rewrite, and Groq's list of request fields it rejects, its `reasoning_content` removal on
// messages, and its 32,768-token output cap. Changed: hosts match on the parsed hostname (the
// host or a subdomain of it), not a substring of the URL. Not taken: the 1,024-token default
// cap on OpenRouter (it would truncate coding answers) and the OpenRouter 402 retry with a
// smaller `max_tokens`.

/** Fields one OpenAI-compatible host rejects or needs rewritten. */
export interface HostRule {
  /** Hostnames this rule applies to; a subdomain of one matches too. */
  readonly hosts: readonly string[];
  /** Top-level request fields to remove. */
  readonly dropFields?: readonly string[];
  /** Fields to remove from every message. */
  readonly dropMessageFields?: readonly string[];
  /** Message roles to rewrite, old → new. */
  readonly renameRoles?: Readonly<Record<string, string>>;
  /** Cap `max_tokens` and `max_completion_tokens` at this. */
  readonly maxOutputTokens?: number;
}

export const HOST_RULES: readonly HostRule[] = [
  // DeepSeek's Chat API has no `developer` role.
  { hosts: ["api.deepseek.com"], renameRoles: { developer: "user" } },
  // Groq's Chat endpoint is strict about fields it doesn't know.
  {
    hosts: ["api.groq.com"],
    // `prompt_cache_key` (Kimi/OpenAI), `thinking` (Kimi/Anthropic-style toggle), and OpenAI Chat extensions.
    dropFields: ["prompt_cache_key", "thinking", "parallel_tool_calls", "response_format", "reasoning_effort", "service_tier", "store", "verbosity"],
    // DeepSeek's `reasoning_content`, echoed back on assistant messages.
    dropMessageFields: ["reasoning_content"],
    maxOutputTokens: 32_768,
  },
];

const hostMatches = (hostname: string, host: string): boolean => hostname === host || hostname.endsWith(`.${host}`);

/** The rules for a request URL (or base URL). */
export function rulesFor(url: string, rules: readonly HostRule[] = HOST_RULES): HostRule[] {
  let hostname: string;
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return [];
  }
  return rules.filter((rule) => rule.hosts.some((host) => hostMatches(hostname, host.toLowerCase())));
}

/** Apply a host's rules to a Chat Completions request body. Returns a new body; the input is unchanged. */
export function applyHostRules(body: Readonly<Record<string, unknown>>, url: string, rules: readonly HostRule[] = HOST_RULES): Record<string, unknown> {
  const matching = rulesFor(url, rules);
  if (matching.length === 0) return { ...body };
  const out: Record<string, unknown> = { ...body };
  for (const rule of matching) {
    for (const field of rule.dropFields ?? []) delete out[field];
    if (rule.maxOutputTokens !== undefined) {
      for (const key of ["max_completion_tokens", "max_tokens"]) {
        const value = out[key];
        if (typeof value === "number" && value > rule.maxOutputTokens) out[key] = rule.maxOutputTokens;
      }
    }
    const messages = out.messages;
    if (Array.isArray(messages) && (rule.dropMessageFields?.length || rule.renameRoles)) {
      out.messages = messages.map((message: unknown) => {
        if (typeof message !== "object" || message === null || Array.isArray(message)) return message;
        const copy: Record<string, unknown> = { ...message };
        for (const field of rule.dropMessageFields ?? []) delete copy[field];
        const role = copy.role;
        const renamed = typeof role === "string" ? rule.renameRoles?.[role] : undefined;
        if (renamed) copy.role = renamed;
        return copy;
      });
    }
  }
  return out;
}
