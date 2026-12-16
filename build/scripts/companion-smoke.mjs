import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRelay } from "../../relay/src/server.ts";
import { PhoneClient } from "../../core/packages/companion/src/phone-client.ts";

/** Uses the packaged Core's normal native commands and its isolated in-memory keychain. */
export async function verifyCompanion({ workbench, check, waitFor, runCommand, connectWebview, modelCalls, platform }) {
  const before = modelCalls(), relay = createRelay(); let panel, phone;
  await relay.listen({ host: "127.0.0.1", port: 0 });
  const button = async label => Boolean(await waitFor(() => workbench.evaluate('(() => {const button=[...document.querySelectorAll(".monaco-dialog-box .monaco-button,.dialog-box .monaco-button")].find(node=>node.offsetParent!==null&&node.textContent.trim()===' + JSON.stringify(label) + ');if(!button)return false;button.click();return true;})()'), 15000));
  try {
    await runCommand(workbench, "Mermaide: Pair a Phone");
    const input = Boolean(await waitFor(() => workbench.evaluate('Boolean(document.querySelector(".quick-input-widget .quick-input-box input")?.offsetParent)'), 15000));
    check(input, "packaged native pairing asks for a reviewed relay origin"); if (!input) return;
    await workbench.evaluate('(() => {const input=document.querySelector(".quick-input-widget .quick-input-box input");input.focus();input.select();})()');
    await workbench.call("Input.insertText", { text: relay.listeningOrigin });
    for (const type of ["keyDown", "keyUp"]) await workbench.call("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    panel = await waitFor(() => connectWebview(workbench.port, "Pair a phone"), 30000);
    check(Boolean(panel), "packaged native pairing opens a QR panel"); if (!panel) return;
    const uri = await waitFor(() => panel.evaluate('document.querySelector("img")?.getAttribute("src") || null'), 10000);
    check(typeof uri === "string" && uri.startsWith("data:image/png;base64,"), "packaged QR is a local PNG");
    if (!uri?.startsWith("data:image/png;base64,")) return;
    const png = Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64");
    const decoded = await decodePairingQr(png, platform);
    check(Boolean(decoded), "the packaged QR decodes to a pairing payload"); if (!decoded) return;
    let credential = null;
    phone = new PhoneClient({ name: "Packaged phone fixture", fetch, random: size => new Uint8Array(randomBytes(size)), store: { async load() { return credential; }, async save(value) { credential = value; }, async clear() { credential = null; } }, allowLoopback: true, changed: () => {} });
    await phone.pair(decoded);
    check(Boolean(await waitFor(async () => phone.state.state === "pending", 15000)), "packaged phone waits for native fingerprint confirmation");
    const fingerprint = phone.state.device?.fingerprint;
    check(Boolean(fingerprint && await waitFor(() => workbench.evaluate('document.body.textContent.includes(' + JSON.stringify(fingerprint.match(/.{4}/g).join(" ")) + ')'), 15000)), "packaged confirmation displays the phone fingerprint");
    check(modelCalls() === before, "packaged pairing makes zero provider requests");
    if (!await button("Pair phone")) { check(false, "native fingerprint confirmation is available"); return; }
    check(Boolean(await waitFor(async () => phone.state.state === "paired", 15000)), "native confirmation grants the packaged phone access");
    const sessions = await phone.request({ type: "list_sessions" });
    check(sessions.type === "sessions" && sessions.data.sessions.length > 0, "paired phone reads sessions from the packaged owning Core");
    await runCommand(workbench, "Mermaide: Review Paired Phone");
    check(await button("Revoke phone access"), "packaged native review offers revocation");
    check(Boolean(await waitFor(async () => phone.state.state !== "paired", 15000)), "native revocation disconnects the packaged phone");
    await runCommand(workbench, "Mermaide: Review Paired Phone");
    check(Boolean(await waitFor(() => workbench.evaluate('document.body.textContent.includes("No phone is paired with this workspace.")'), 15000)), "packaged revocation clears workspace pairing trust");
    check(modelCalls() === before, "packaged pairing, read, and revocation make zero provider requests");
  } finally { panel?.close(); await phone?.close(); await relay.close(); }
}

export async function decodePairingQr(png, platform) {
  if (platform === "darwin") {
    const decoded = spawnSync("swift", [fileURLToPath(new URL("./companion-qr.swift", import.meta.url))], { input: png, maxBuffer: 16384 });
    return decoded.status === 0 ? decoded.stdout.toString("utf8") : undefined;
  }

  // Expo already locks this reader. Use its installed WASM so verification makes no CDN request.
  const { prepareZXingModule, readBarcodes } = await import("zxing-wasm/reader");
  const wasmBinary = readFileSync(new URL(import.meta.resolve("zxing-wasm/reader/zxing_reader.wasm")));
  prepareZXingModule({ overrides: { wasmBinary } });
  const codes = await readBarcodes(png, { formats: ["QRCode"], maxNumberOfSymbols: 2 });
  return codes.length === 1 ? codes[0].text : undefined;
}
