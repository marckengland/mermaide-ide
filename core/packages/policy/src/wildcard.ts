// Copyright (c) 2026 Kilo Code
// Copyright (c) 2025 opencode
// SPDX-License-Identifier: MIT
// Ported from: Kilo-Org/kilocode@7d977bce994af36f0edf752cb53e3aefc7aeb214 packages/opencode/src/util/wildcard.ts
//
// Modified by the Mermaide contributors: `match` only (the `all` helpers pick the most specific
// pattern, and Mermaide's rules are last-match-wins instead, see rules.ts), without remeda.
// Added: a `**/` path segment matches zero or more folders, so `**/.env*` also matches `.env` at
// the workspace root. Compiled patterns are cached. Taken as-is: `*` matches anything, `?` one
// character, a trailing ` *` also matches the command with no arguments (`ls *` matches `ls`),
// backslashes fold to slashes, and matching ignores case on Windows.

const cache = new Map<string, RegExp>();
const CACHE_LIMIT = 2048;

function compile(pattern: string): RegExp {
  const cached = cache.get(pattern);
  if (cached) return cached;
  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&") // escape special regex chars
    .replace(/\*\*\//g, "\u0000") // `**/`: zero or more folders
    .replace(/\*/g, ".*") // * becomes .*
    .replace(/\?/g, ".") // ? becomes .
    .replaceAll("\u0000", "(?:.*/)?");
  // If pattern ends with " *" (space + wildcard), make the trailing part optional
  // This allows "ls *" to match both "ls" and "ls -la"
  if (escaped.endsWith(" .*")) escaped = `${escaped.slice(0, -3)}( .*)?`;
  const flags = process.platform === "win32" ? "si" : "s";
  const regex = new RegExp(`^${escaped}$`, flags);
  if (cache.size >= CACHE_LIMIT) cache.clear();
  cache.set(pattern, regex);
  return regex;
}

/** Whether `input` matches the wildcard `pattern` (`*`, `?`, and `**` + `/` for folders). */
export function match(input: string, pattern: string): boolean {
  return compile(pattern).test(input.replaceAll("\\", "/"));
}
