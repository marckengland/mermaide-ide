import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node";
const connection = createMessageConnection(new StreamMessageReader(process.stdin), new StreamMessageWriter(process.stdout));
let supportsVersion = false;
const publish = (uri, text, version) => {
  if (text.includes("TIMEOUT")) return;
  const diagnostic = text.includes("ERROR:") ? [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, source: "fake", code: 1001, message: text.split("ERROR:")[1].trim() }] : [];
  const params = { uri, diagnostics: diagnostic, ...(text.includes("UNVERSIONED") || !supportsVersion ? {} : { version }) };
  if (text.includes("STALE_THEN_ERROR")) {
    void connection.sendNotification("textDocument/publishDiagnostics", { uri, version: version - 1, diagnostics: [] });
    setTimeout(() => void connection.sendNotification("textDocument/publishDiagnostics", params), 20);
  } else if (text.includes("DELAY")) setTimeout(() => void connection.sendNotification("textDocument/publishDiagnostics", params), 20);
  else void connection.sendNotification("textDocument/publishDiagnostics", params);
};
connection.onRequest("initialize", (params) => { supportsVersion = params.capabilities?.textDocument?.publishDiagnostics?.versionSupport === true; return { capabilities: { textDocumentSync: 1 } }; });
connection.onNotification("textDocument/didOpen", ({ textDocument }) => publish(textDocument.uri, textDocument.text, textDocument.version));
connection.onNotification("textDocument/didChange", ({ textDocument, contentChanges }) => publish(textDocument.uri, contentChanges.at(-1).text, textDocument.version));
connection.onRequest("shutdown", () => null);
connection.onNotification("exit", () => process.exit(0));
connection.listen();
