import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { CoreCall } from "../src/chat/store.ts";
const control = vi.hoisted(() => ({ commands: new Map<string, () => Promise<void>>(), tree: undefined as any, pick: vi.fn(), save: vi.fn(), notice: vi.fn(), documents: [] as string[], writes: [] as Uint8Array[], providers: new Map<string, { provideTextDocumentContent(uri: { toString(): string }): string }>() }));
vi.mock("vscode", () => ({
  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
  TreeItem: class { constructor(public label: string) {} }, TreeItemCollapsibleState: { None: 0 }, ThemeIcon: class { constructor(public id: string) {} },
  commands: { registerCommand: (id: string, run: () => Promise<void>) => { control.commands.set(id, run); return { dispose() { control.commands.delete(id); } }; }, executeCommand: async () => undefined },
  l10n: { t: (message: string, ...args: unknown[]) => message.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)])) },
  window: { createTreeView: (_id: string, options: { treeDataProvider: unknown }) => { control.tree = options.treeDataProvider; return { dispose() {} }; }, showQuickPick: control.pick, showSaveDialog: control.save, showInformationMessage: control.notice, showWarningMessage: control.notice, showTextDocument: async () => undefined },
  workspace: { registerTextDocumentContentProvider: (scheme: string, provider: { provideTextDocumentContent(uri: { toString(): string }): string }) => { control.providers.set(scheme, provider); return { dispose() { control.providers.delete(scheme); } }; },
    openTextDocument: async (uri: { scheme: string; toString(): string }) => { const text = control.providers.get(uri.scheme)!.provideTextDocumentContent(uri); control.documents.push(text); return { getText: () => text }; },
    fs: { writeFile: async (_uri: unknown, bytes: Uint8Array) => { control.writes.push(bytes); } } },
  Uri: { parse: (value: string) => ({ scheme: value.split(":")[0], toString: () => value }) },
}));
import { registerDoctor } from "../src/doctor/ui.ts";
const report = { version: 1, at: "2026-11-06T03:00:00.000Z", complete: true, checks: [{ id: "graph", category: "graph", label: "Graph health", status: "warn", code: "unavailable", fix: "Install the graph component." }] };
const files = [{ name: "doctor.json", contents: '{"checks":[]}' }, { name: "config.json", contents: '{"version":1}' }];
const preview = { id: "sup_" + "a".repeat(32), digest: createHash("sha256").update(JSON.stringify(files)).digest("hex"), expiresAt: "2099-11-06T03:00:00.000Z", files };
const bytes = Buffer.from("reviewed ZIP fixture"), download = { fileName: "mermaide-support.zip", sha256: createHash("sha256").update(bytes).digest("hex"), base64: bytes.toString("base64") };
afterEach(() => { control.commands.clear(); control.documents.length = 0; control.writes.length = 0; control.tree = undefined; vi.resetAllMocks(); });
function core(corrupt = false) {
  const sent: [string, unknown][] = [];
  const call: CoreCall = async (route, input) => { sent.push([route, input]); return route === "getDoctor" ? { ok: true, value: report } : route === "prepareSupport" ? { ok: true, value: preview } : route === "downloadSupport" ? { ok: true, value: corrupt ? { ...download, sha256: "0".repeat(64) } : download } : { ok: false, error: { code: "unavailable", message: "Unavailable.", status: 503 } }; };
  return { call, sent };
}
it("opens native status and fix rows through Doctor's read-only API", async () => {
  const h = core(), ui = registerDoctor(h.call); expect(h.sent).toEqual([]); await control.commands.get("mermaide.doctor.open")!();
  const items = await control.tree.getChildren(), row = control.tree.getTreeItem(items[0]);
  expect(row.label).toContain("WARN"); expect(row.tooltip).toContain("Install the graph component."); expect(row.accessibilityInformation.label).toContain("unavailable");
  expect(h.sent).toEqual([["getDoctor", {}]]); ui.dispose();
});
it("requires each read-only preview and explicit save before downloading the exact digest", async () => {
  const h = core(), ui = registerDoctor(h.call);
  control.notice.mockResolvedValue("Continue review");
  control.pick.mockImplementation(async (items: { id: string }[]) => items.find(item => item.id === files[control.documents.length]?.name) ?? items.find(item => item.id === "save"));
  control.save.mockResolvedValue({ scheme: "file" }); await control.commands.get("mermaide.doctor.exportSupport")!();
  expect(control.documents).toEqual(files.map(file => file.contents)); expect(control.writes).toEqual([bytes]);
  expect(h.sent).toEqual([["prepareSupport", { body: {} }], ["downloadSupport", { params: { id: preview.id }, body: { digest: preview.digest } }]]); ui.dispose();
});
it("cancelling review or receiving mismatched download bytes writes nothing", async () => {
  const h = core(true), ui = registerDoctor(h.call); control.pick.mockResolvedValue(undefined); await control.commands.get("mermaide.doctor.exportSupport")!();
  expect(h.sent).toHaveLength(1); expect(control.writes).toHaveLength(0);
  control.notice.mockResolvedValue("Continue review");
  control.pick.mockImplementation(async (items: { id: string }[]) => items.find(item => item.id === files[control.documents.length]?.name) ?? items.find(item => item.id === "save"));
  control.save.mockResolvedValue({ scheme: "file" }); await control.commands.get("mermaide.doctor.exportSupport")!(); expect(control.writes).toHaveLength(0); expect(control.notice).toHaveBeenCalled(); ui.dispose();
});
it("lets the user read a file before explicitly continuing its review", async () => {
  const h = core(), ui = registerDoctor(h.call);
  control.pick.mockResolvedValueOnce({ id: files[0]!.name }).mockResolvedValue(undefined);
  control.notice.mockResolvedValue(undefined); await control.commands.get("mermaide.doctor.exportSupport")!();
  expect(control.documents).toEqual([files[0]!.contents]); expect(control.writes).toHaveLength(0);
  expect(control.notice).toHaveBeenCalledWith(expect.stringContaining("Review"), "Continue review", "Cancel"); expect(h.sent).toHaveLength(1); ui.dispose();
});
it("opens a bounded full-verification audit snapshot through the read-only provider without saving",async()=>{
 const sent:unknown[]=[];const page={integrity:{state:"healthy",entries:0,published:0,head:null,checked:0,verification:"full",complete:true},entries:[],next:null};
 const call:CoreCall=async(route,input)=>{sent.push([route,input]);return{ok:true,value:page};};const ui=registerDoctor(call);await control.commands.get("mermaide.audit.open")!();
 expect(sent).toEqual([["getAudit",{query:{limit:50,verify:"true"}}]]);expect(control.documents.map(text=>JSON.parse(text))).toEqual([page]);expect(control.writes).toHaveLength(0);ui.dispose();expect(control.commands.has("mermaide.audit.open")).toBe(false);
});
