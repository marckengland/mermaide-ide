// Copyright (c) 2026 Kilo Code
// SPDX-License-Identifier: MIT
// Ported from: Kilo-Org/kilocode@7d977bce994af36f0edf752cb53e3aefc7aeb214 packages/opencode/src/kilocode/bash-hierarchy.ts
//
// Modified by the Mermaide contributors: a plain function over a readonly argv. Taken as-is:
// the "always allow" patterns for a command, one wildcard per arity level plus the exact text
// when it's more specific than the arity prefix.
import { prefix } from "./arity.ts";

/**
 * Hierarchical "always allow" patterns for a shell command, added to `target`.
 *
 * Given `["npm", "install", "lodash"]` with text `"npm install lodash"`, adds `"npm *"`,
 * `"npm install *"`, and `"npm install lodash"`. When the exact text is the arity prefix
 * (`"git branch"`), it's skipped, because `"git branch *"` already covers it.
 */
export function addAll(target: Set<string>, command: readonly string[], text: string): void {
  const words = prefix(command);
  // A wildcard at each arity level: "git *", "git branch *", and so on.
  for (let i = 1; i <= words.length; i++) target.add(`${words.slice(0, i).join(" ")} *`);
  // The exact text only when it's more specific than the arity prefix.
  if (text !== words.join(" ")) target.add(text);
}
