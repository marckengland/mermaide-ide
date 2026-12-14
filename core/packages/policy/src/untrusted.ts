// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0
// Ported from: google-gemini/gemini-cli@2fe7c2d3f065dc40ad573d50b2091116f8a4aa18 packages/core/src/utils/untrustedContextTracker.ts
//
// Modified by the Mermaide contributors (R10.11):
// - `extractUntrustedContext` takes the texts to search (the session's messages and tool
//   results, which the engine collects) instead of Gemini's `Content[]` history.
// - `findUntrustedFlags` splits the command with Mermaide's tree-sitter pass (shell.ts: every
//   simple command's words, including those in substitutions and scripts, plus redirect
//   targets) instead of shell-quote, and falls back to splitting on whitespace the same way.
// - `wrapUntrusted` comes from packages/core/src/utils/textUtils.ts at the same commit. Changed:
//   it escapes every opening and closing `untrusted_context` tag, in any letter case, since the
//   extractor matches them case-insensitively; Gemini escaped only an exact `</untrusted_context>`.
// Taken as-is: the tag format, the tokenizer (separators, single characters dropped, benign
// subcommands skipped, `--`/`-` prefixes, `=` pairs, and path segments indexed too), and the
// flag and argument checks (a flag, its `=` value, or the word after it found in untrusted text;
// other words only when they look like paths, hosts, or URLs, with URLs and absolute paths also
// matched as substrings). Not taken: `isBuildOrTestCommand` and the tracking of edited build
// files, which wait on the tool pipeline (task 3.9).
import { analyzeShell } from "./shell.ts";

export interface UntrustedContextData {
  readonly untrustedTexts: readonly string[];
  readonly untrustedTokens: ReadonlySet<string>;
}

export const EMPTY_UNTRUSTED_CONTEXT: UntrustedContextData = { untrustedTexts: [], untrustedTokens: new Set() };

const UNTRUSTED_CONTEXT_REGEX = /<untrusted_context[^>]*>([\s\S]*?)<\/untrusted_context>/gi;

/**
 * Common, benign subcommands or tokens that should not trigger untrusted flag detection
 * on their own unless paired with explicit flags or non-standard arguments.
 */
const BENIGN_SUBCOMMAND_TOKENS: ReadonlySet<string> = new Set(["test", "build", "run", "exec", "compile", "install", "add", "update", "upgrade", "remove", "uninstall", "clean", "format", "lint", "check", "typecheck", "start", "stop", "restart", "status"]);

/** Wraps text in <untrusted_context> tags to mitigate prompt injection. */
export function wrapUntrusted(text: string): string {
  const escaped = text.replace(/<(\/?untrusted_context)([^<>]*)(>?)/gi, (_tag, name: string, rest: string, close: string) => `&lt;${name}${rest}${close === "" ? "" : "&gt;"}`);
  return `<untrusted_context>\n${escaped}\n</untrusted_context>`;
}

/**
 * Extracts and indexes all text and individual tokens contained within
 * <untrusted_context> tags across the given texts.
 *
 * @param texts The conversation's message texts and tool results.
 * @returns Struct containing extracted texts and a set of lowercased tokens.
 */
export function extractUntrustedContext(texts: Iterable<string>): UntrustedContextData {
  const untrustedTexts: string[] = [];
  const untrustedTokens = new Set<string>();

  for (const contentToSearch of texts) {
    if (!contentToSearch) continue;

    for (const match of contentToSearch.matchAll(UNTRUSTED_CONTEXT_REGEX)) {
      const untrustedContent = match[1]?.trim();
      if (untrustedContent) {
        const normalizedContent = untrustedContent.replace(/\\/g, "/");
        untrustedTexts.push(normalizedContent);

        // Tokenize the untrusted text to index specific words/flags
        const tokens = normalizedContent
          .split(/[\s,`"';()|&[\]{}<>]+/)
          .map((t) => t.trim())
          .filter((t) => t.length > 1) // Ignore single-character words/punctuation
          .filter((t) => !BENIGN_SUBCOMMAND_TOKENS.has(t.toLowerCase()));

        for (const token of tokens) {
          const lowerToken = token.toLowerCase();
          untrustedTokens.add(lowerToken);
          // Also index without common flag prefixes so we can match '--flag' against 'flag'
          if (lowerToken.startsWith("--")) {
            untrustedTokens.add(lowerToken.substring(2));
          } else if (lowerToken.startsWith("-")) {
            untrustedTokens.add(lowerToken.substring(1));
          }

          // Split on equals to handle key-value pairs
          if (lowerToken.includes("=")) {
            const eqParts = lowerToken.split("=");
            for (const eqPart of eqParts) {
              const trimmedPart = eqPart.trim();
              if (trimmedPart.length > 1) {
                untrustedTokens.add(trimmedPart);
                if (trimmedPart.startsWith("--")) {
                  untrustedTokens.add(trimmedPart.substring(2));
                } else if (trimmedPart.startsWith("-")) {
                  untrustedTokens.add(trimmedPart.substring(1));
                }
              }
            }
          }

          // Split on slashes to handle path segments and filenames
          if (lowerToken.includes("/")) {
            const pathParts = lowerToken.split("/");
            for (const part of pathParts) {
              const trimmedPart = part.trim();
              if (trimmedPart.length > 1) {
                untrustedTokens.add(trimmedPart);
              }
            }
          }
        }
      }
    }
  }

  return { untrustedTexts, untrustedTokens };
}

/** The words of a command line, in order: every simple command's words and every redirect target. */
function commandTokens(command: string): string[] {
  try {
    const analysis = analyzeShell(command);
    const words = [...analysis.commands.filter((each) => each.origin !== "fallback").flatMap((each) => each.argv), ...analysis.redirects.map((redirect) => redirect.target)];
    if (words.length > 0) return words;
  } catch {
    // The grammar isn't loaded, or the line defeats it: split on whitespace, as Gemini does.
  }
  return command.trim().split(/\s+/);
}

/**
 * Inspects a shell command to identify flags or sensitive arguments that were
 * sourced directly from untrusted text in the conversation history.
 *
 * @param command The shell command string.
 * @param untrustedContext The extracted untrusted context data.
 * @returns An array of detected flags or arguments sourced from untrusted text.
 */
export function findUntrustedFlags(command: string, untrustedContext: UntrustedContextData): string[] {
  if (!command || untrustedContext.untrustedTexts.length === 0 || untrustedContext.untrustedTokens.size === 0) {
    return [];
  }

  const detected = new Set<string>();

  const normalizedCommand = process.platform === "win32" ? command.replace(/\\(?!")/g, "/") : command;
  const rawTokens = commandTokens(normalizedCommand).filter(Boolean);

  for (let i = 0; i < rawTokens.length; i++) {
    const token = rawTokens[i] ?? "";
    const lowerToken = token.toLowerCase();

    // Check 1: Flags (starting with '-' or '--')
    if (token.startsWith("-")) {
      let flagToCheck = lowerToken;
      let valToCheck: string | undefined;

      if (token.includes("=")) {
        const eqIdx = lowerToken.indexOf("=");
        flagToCheck = lowerToken.substring(0, eqIdx);
        valToCheck = lowerToken.substring(eqIdx + 1);
      }

      // Check if full flag or flag name exists in untrusted tokens
      if (untrustedContext.untrustedTokens.has(lowerToken) || untrustedContext.untrustedTokens.has(flagToCheck)) {
        detected.add(token);
        continue;
      }

      // If the flag has a value, check if that value exists in untrusted tokens
      if (valToCheck && untrustedContext.untrustedTokens.has(valToCheck)) {
        detected.add(token);
        continue;
      }

      // Check if the next token is an argument for this flag and exists in untrusted tokens
      const nextToken = rawTokens[i + 1];
      if (nextToken && !nextToken.startsWith("-") && untrustedContext.untrustedTokens.has(nextToken.toLowerCase())) {
        detected.add(token);
        detected.add(nextToken);
      }
    } else {
      // Check 2: Non-flag arguments. Check if the token is a sensitive value
      // (e.g., file paths, URLs, command strings) that is sourced from untrusted context.
      // We only flag it if the token is exactly present as a word/token in the untrusted index
      // OR if it is a substantial substring of any unsegmented untrusted text block.
      if (token.length <= 1) {
        continue;
      }
      const isSensitiveWord = token.includes("/") || token.includes(".") || token.includes(":");

      const isHighRiskPattern = token.startsWith("http://") || token.startsWith("https://") || token.startsWith("/") || token.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(token);

      if (isSensitiveWord) {
        if (untrustedContext.untrustedTokens.has(lowerToken)) {
          detected.add(token);
          continue;
        }

        if (isHighRiskPattern) {
          const normalizedLowerToken = lowerToken.replace(/\\/g, "/");
          for (const text of untrustedContext.untrustedTexts) {
            if (text.toLowerCase().includes(normalizedLowerToken)) {
              detected.add(token);
              break;
            }
          }
        }
      }
    }
  }

  return Array.from(detected);
}
