// Copyright (c) 2024-2025 DeepSeek-TUI Contributors
// SPDX-License-Identifier: MIT
// Ported from: Hmbown/Codewhale@5765d80278f7184d187fa6682ba96b403a006523 crates/runtime/src/tool_history_repair.rs
//
// Modified by the Mermaide contributors: translated from Rust to TypeScript over
// Mermaide's HistoryMessage type. The algorithm, the repair text, and the receipt wording
// are unchanged. The function returns a new array instead of mutating in place.

import type { ContentPart, HistoryMessage } from "@mermaide/protocol";

export const CRASH_REPAIR_CONTENT = "Tool call interrupted by process exit; terminal status: crashed_and_repaired.";

export interface ToolRepairReceipt {
  /** Tool calls that had no result; each got a synthetic error result. */
  readonly repairedCallIds: readonly string[];
  /** Second and later results for the same call; dropped. */
  readonly duplicateResultIds: readonly string[];
  /** Results with no matching call before them in the same turn; dropped. */
  readonly orphanResultIds: readonly string[];
}

export const isEmptyReceipt = (receipt: ToolRepairReceipt): boolean =>
  receipt.repairedCallIds.length === 0 && receipt.duplicateResultIds.length === 0 && receipt.orphanResultIds.length === 0;

export const receiptMessage = (receipt: ToolRepairReceipt): string =>
  `[tool_history_repair] Repaired ${receipt.repairedCallIds.length} crashed tool call(s); quarantined ${receipt.duplicateResultIds.length} duplicate and ${receipt.orphanResultIds.length} orphan terminal result(s).`;

/**
 * Make every tool call have exactly one result, placed right after the assistant message
 * that made it. Providers reject histories that break this rule.
 *
 * - `forProvider: true` builds a request: no visible receipt is appended, so the history
 *   never ends with an assistant message the provider would read as a prefill.
 * - `forProvider: false` repairs stored history and appends the receipt so the user sees it.
 *
 * Running it on its own output changes nothing (idempotent).
 */
export function repairToolCallPairs(
  messages: readonly HistoryMessage[],
  options: { readonly forProvider: boolean },
): { readonly messages: HistoryMessage[]; readonly receipt: ToolRepairReceipt } {
  let pendingCallMessage: number | undefined;
  let pendingCallIds: string[] = [];
  const retainedForPending = new Set<string>();
  const missingByMessage = new Map<number, string[]>();
  const repairedCallIds: string[] = [];
  const duplicateResultIds: string[] = [];
  const orphanResultIds: string[] = [];
  const keepResults = new Set<number>();
  let resultOrdinal = 0;

  const recordMissing = () => {
    if (pendingCallMessage === undefined) return;
    const missing = pendingCallIds.filter((id) => !retainedForPending.has(id));
    if (missing.length === 0) return;
    repairedCallIds.push(...missing);
    missingByMessage.set(pendingCallMessage, missing);
  };

  messages.forEach((message, messageIndex) => {
    if (message.role === "assistant") {
      recordMissing();
      pendingCallIds = message.content.flatMap((part) => (part.type === "tool-call" ? [part.callId] : []));
      pendingCallMessage = pendingCallIds.length > 0 ? messageIndex : undefined;
      retainedForPending.clear();
    }
    for (const part of message.content) {
      if (part.type !== "tool-result") continue;
      const ordinal = resultOrdinal++;
      const followsKnownCall = pendingCallMessage !== undefined && pendingCallMessage < messageIndex && pendingCallIds.includes(part.callId);
      if (!followsKnownCall) orphanResultIds.push(part.callId);
      else if (retainedForPending.has(part.callId)) duplicateResultIds.push(part.callId);
      else {
        retainedForPending.add(part.callId);
        keepResults.add(ordinal);
      }
    }
  });
  recordMissing();

  const receipt: ToolRepairReceipt = { repairedCallIds, duplicateResultIds, orphanResultIds };
  if (isEmptyReceipt(receipt)) return { messages: [...messages], receipt };

  const rebuilt: HistoryMessage[] = [];
  let seenResultOrdinal = 0;
  messages.forEach((message, messageIndex) => {
    const content: ContentPart[] = message.content.filter((part) => {
      if (part.type !== "tool-result") return true;
      return keepResults.has(seenResultOrdinal++);
    });
    if (content.length > 0) rebuilt.push({ role: message.role, content });
    const missing = missingByMessage.get(messageIndex);
    if (missing) {
      rebuilt.push({
        role: "user",
        content: missing.map((callId) => ({ type: "tool-result", callId, output: CRASH_REPAIR_CONTENT, isError: true })),
      });
    }
  });
  if (!options.forProvider) rebuilt.push({ role: "assistant", content: [{ type: "text", text: receiptMessage(receipt) }] });
  return { messages: rebuilt, receipt };
}
