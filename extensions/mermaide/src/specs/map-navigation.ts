import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { SpecMapNavigation, SpecMapSnapshot, TaskReceiptList, WebviewToHost, type SpecMapSource, type SpecMapNode, type TaskReceipt } from "@mermaide/protocol";
import type { CoreCall, CallResult } from "../chat/store.ts";
import { checkExclusion } from "../chat/exclusion.ts";

const refused = (message: string): CallResult => ({ ok: false, error: { status: 409, code: "conflict", message } });
const inside = (root: string, file: string) => { const rel = path.relative(root, file); return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel); };

/** Resolve IDs against a fresh admitted snapshot; a webview never supplies an openable path. */
export class SpecMapNavigator {
  constructor(readonly options: {
    readonly workspace: string;
    readonly call: CoreCall;
    readonly openSource: (source: SpecMapSource, beside: boolean) => Promise<void>;
    readonly openReceipt: (receipt: TaskReceipt, identity?: SpecMapNode["details"]) => Promise<void>;
  }) {}

  async open(raw: unknown): Promise<CallResult> {
    const request = SpecMapNavigation.safeParse(raw);
    if (!request.success) return refused("Invalid Spec Map navigation request.");
    const { spec, query, snapshotId, targetId } = request.data;
    try {
      const reply = await this.options.call("getSpecMap", { params: { id: spec }, query });
      if (!reply.ok) return reply;
      const parsed = SpecMapSnapshot.safeParse(reply.value);
      if (!parsed.success) return refused("The Core returned an invalid Spec Map.");
      const map = parsed.data;
      if (map.spec !== spec || query.root !== undefined && map.root !== query.root || map.snapshotId !== snapshotId) return refused("The Spec Map changed. Refresh it before opening this target.");
      const edge = map.edges.find((candidate) => candidate.id === targetId);
      const node = map.nodes.find((candidate) => candidate.id === targetId) ?? (edge?.kind === "evidence" ? map.nodes.find((candidate) => candidate.id === edge.to) : undefined);
      const source = node?.source ?? edge?.source;
      if (source) {
        const root = await realpath(this.options.workspace);
        const file = path.resolve(root, source.file);
        if (!inside(root, file) || !inside(root, await realpath(file))) return refused("The source is outside this workspace.");
        const [status] = await checkExclusion(this.options.call, [file]);
        if (!status || status.excluded !== null) return refused("The source is excluded.");
        const bytes = await readFile(file);
        if (createHash("sha256").update(bytes).digest("hex") !== source.sha256) return refused("The source changed. Refresh the Spec Map.");
        await this.options.openSource(source, node?.kind === "criterion");
        return { ok: true, value: null };
      }
      if (node?.receipt) {
        const result = await this.options.call("listTaskReceipts", { params: { id: spec }, query: { root: map.root, task: node.receipt.task } });
        if (!result.ok) return result;
        const receipts = TaskReceiptList.safeParse(result.value);
        const matching = receipts.success ? receipts.data.receipts.filter((item) => item.spec === spec && item.root === map.root && item.task === node.receipt!.task && item.startedAt === node.receipt!.startedAt && (node.receipt!.sessionId === undefined || item.sessionId === node.receipt!.sessionId)) : [];
        const receipt = matching.length === 1 ? matching[0] : undefined;
        if (!receipt) return refused("This receipt is no longer available.");
        await this.options.openReceipt(receipt, node.details);
        return { ok: true, value: null };
      }
      return refused("This target has no available source or receipt.");
    } catch (error) {
      return refused(error instanceof Error ? error.message : "The target could not be opened.");
    }
  }
}

/** Only the dedicated map panel installs this handler; other surfaces cannot navigate. */
export function receiveSpecMapMessage(navigator: Pick<SpecMapNavigator, "open">, port: { postMessage(message: unknown): unknown }, raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || !("type" in raw) || raw.type !== "specMap.open") return false;
  const parsed = WebviewToHost.safeParse(raw);
  if (parsed.success && parsed.data.type === "specMap.open") {
    const { type: _type, id, ...request } = parsed.data;
    void navigator.open(request).then((result) => port.postMessage({ type: "result", id, result }));
  } else if ("id" in raw && typeof raw.id === "string" && raw.id.length > 0 && raw.id.length <= 64) {
    void port.postMessage({ type: "result", id: raw.id, result: refused("Invalid Spec Map navigation request.") });
  }
  return true;
}
