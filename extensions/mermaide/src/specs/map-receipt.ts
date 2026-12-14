import type { SpecMapNode, TaskReceipt } from "@mermaide/protocol";
import type { T } from "./tasks.ts";

/** Historical outputs and paths cannot be re-admitted from an unstructured receipt. */
export function mapReceiptMarkdown(receipt: TaskReceipt, identity: SpecMapNode["details"], t: T): string {
  const json = JSON.stringify(identity, null, 2);
  const longest = (json.match(/`+/g) ?? []).reduce((length, run) => Math.max(length, run.length), 2);
  const fence = String.fromCharCode(96).repeat(longest + 1);
  return [
    "# " + t("Spec Map receipt"), "",
    t("Spec: {0}", receipt.spec), t("Root: {0}", receipt.root), t("Task: {0}", receipt.task),
    t("Started: {0}", receipt.startedAt), "",
    t("This preview shows admitted verification metadata. Historical output and file lists are omitted."), "",
    ...(identity?.diagnostic === "loopback_listener_denied" ? [t("The sandboxed check reported a denied loopback listener."), ""] : []),
    ...(identity?.outcome === "timeout" ? [t("The check timed out."), ""] : []),
    "## " + t("Verification identity"), "", fence + "json", json, fence, "",
  ].join("\n");
}
