// Task 3.9: forwarding Code-OSS diagnostics to the Core. Each request is checked against the
// route's own body schema and fed to the Core's real DiagnosticsHub, as the route would.
import { DiagnosticsHub } from "@mermaide/lsp";
import { PutDiagnosticsRequest, type RouteId } from "@mermaide/protocol";
import { describe, expect, it } from "vitest";
import { DiagnosticsForwarder, toDiagnostic, type EditorDiagnostic } from "../src/diagnostics/forward.ts";

const ROOT = "/work/app";
const problem = (line: number, message: string, severity = 0): EditorDiagnostic => ({ severity, message, source: "ts", code: { value: 2322 }, range: { start: { line, character: 1 }, end: { line, character: 5 } } });

function setup(editor: Map<string, EditorDiagnostic[]>) {
  const hub = new DiagnosticsHub();
  const sent: { route: RouteId; body: unknown }[] = [];
  const forwarder = new DiagnosticsForwarder({
    root: ROOT,
    read: (file) => editor.get(file) ?? [],
    debounceMs: 5,
    call: (route, request) => {
      const body = PutDiagnosticsRequest.parse((request as { body: unknown }).body);
      sent.push({ route, body });
      return Promise.resolve({ ok: true, value: hub.putFromIde({ files: body.files, replace: body.replace }) });
    },
  });
  return { hub, sent, forwarder };
}

describe("DiagnosticsForwarder", () => {
  it("resyncs everything with replace, then sends only the files that changed", async () => {
    const editor = new Map([
      [`${ROOT}/src/a.ts`, [problem(2, "Type 'string' is not assignable to type 'number'.")]],
      [`${ROOT}/src/b.ts`, []],
      ["/elsewhere/c.ts", [problem(0, "outside the workspace")]],
    ]);
    const { hub, sent, forwarder } = setup(editor);
    await forwarder.resync([...editor]);
    expect(sent).toEqual([{ route: "putDiagnostics", body: { replace: true, files: [{ path: "src/a.ts", diagnostics: [toDiagnostic(problem(2, "Type 'string' is not assignable to type 'number'."))] }] } }]);
    expect(hub.ideFile("src/a.ts")).toEqual([{ severity: "error", message: "Type 'string' is not assignable to type 'number'.", source: "ts", code: "2322", range: { startLine: 2, startCharacter: 1, endLine: 2, endCharacter: 5 } }]);

    // The error is fixed and a warning appears elsewhere; changes arrive in a burst.
    editor.set(`${ROOT}/src/a.ts`, []);
    editor.set(`${ROOT}/src/b.ts`, [problem(0, "unused", 1)]);
    forwarder.changed([`${ROOT}/src/a.ts`]);
    forwarder.changed([`${ROOT}/src/b.ts`, "/elsewhere/c.ts"]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await forwarder.flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.body).toMatchObject({ replace: false, files: [{ path: "src/a.ts", diagnostics: [] }, { path: "src/b.ts" }] });
    expect([...hub.ideAll().keys()]).toEqual(["src/b.ts"]);
    expect(hub.ideFile("src/b.ts")[0]?.severity).toBe("warning");
    forwarder.dispose();
  });

  it("logs, instead of throwing, when the Core refuses", async () => {
    const lines: string[] = [];
    const forwarder = new DiagnosticsForwarder({ root: ROOT, read: () => [], log: (line) => lines.push(line), call: () => Promise.resolve({ ok: false, error: { status: 503, code: "unavailable", message: "down" } }) });
    await forwarder.resync([]);
    expect(lines).toEqual(["diagnostics weren't sent to the Core: down"]);
  });
});
