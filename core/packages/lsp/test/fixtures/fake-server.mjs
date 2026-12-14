// A small real language server for the LSP client's tests: stdio JSON-RPC (vscode-jsonrpc),
// full-text sync, and one error diagnostic for each line with `ERROR: <message>`.
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node";

const connection = createMessageConnection(new StreamMessageReader(process.stdin), new StreamMessageWriter(process.stdout));
const publish = (uri, text) => {
  const diagnostics = text.split("\n").flatMap((line, index) => {
    const at = line.indexOf("ERROR:");
    return at < 0 ? [] : [{ range: { start: { line: index, character: at }, end: { line: index, character: line.length } }, severity: 1, source: "fake", code: 42, message: line.slice(at + 6).trim() }];
  });
  void connection.sendNotification("textDocument/publishDiagnostics", { uri, diagnostics });
};
connection.onRequest("initialize", async (params) => {
  // Ask the client for configuration, as real servers do; it must answer.
  const config = await connection.sendRequest("workspace/configuration", { items: [{ section: "fake" }] });
  return { capabilities: { textDocumentSync: 1 }, serverInfo: { name: "fake", version: String(config.length) }, rootUri: params.rootUri };
});
connection.onNotification("initialized", () => undefined);
connection.onNotification("textDocument/didOpen", ({ textDocument }) => publish(textDocument.uri, textDocument.text));
connection.onNotification("textDocument/didChange", ({ textDocument, contentChanges }) => publish(textDocument.uri, contentChanges.at(-1).text));
connection.onRequest("shutdown", () => null);
connection.onNotification("exit", () => process.exit(0));
connection.listen();
