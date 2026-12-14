import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import { toDataURL } from "qrcode";
import { CompanionPairResponse, CompanionStatus, SessionId, type EventEnvelope, type PairingOffer } from "@mermaide/protocol";
import type { CoreCall } from "../chat/store.ts";
import { companionMarkup } from "./markup.ts";

interface View { panel: vscode.WebviewPanel; offer: PairingOffer; identity: unknown; abort: AbortController; complete: boolean }
export function registerCompanion(options: { call: CoreCall; selected: () => SessionId | null; open: (id: SessionId) => Promise<void>; identity: () => unknown }) {
  const disposables: vscode.Disposable[] = [], pending = new Set<Promise<unknown>>(); let view: View | undefined, disposed = false, pairing = false;
  const track = <T>(task: Promise<T>): Promise<T> => { pending.add(task); void task.finally(() => pending.delete(task)).catch(() => {}); return task; };
  const status = async () => { const result = await options.call("getCompanion", {}); if (!result.ok) throw new Error("Unavailable"); return CompanionStatus.parse(result.value); };
  const current = (identity: unknown) => !disposed && identity === options.identity();
  const confirm = async (before: CompanionStatus, identity: unknown): Promise<boolean> => {
    if (!before.device || !before.routeId || before.state !== "pending") return false;
    const fingerprint = before.device.fingerprint.match(/.{4}/g)!.join(" ");
    const accept = vscode.l10n.t("Pair phone");
    const chosen = await vscode.window.showWarningMessage(vscode.l10n.t("Pair {0}?", before.device.name), { modal: true, detail: vscode.l10n.t("Compare this fingerprint with the one on your phone: {0}. Pair only when they match. The phone can read this workspace’s sessions and answer attention through the existing Core gates.", fingerprint) }, accept);
    if (!current(identity)) return false;
    const latest = await status();
    if (!current(identity) || latest.state !== "pending" || latest.routeId !== before.routeId || latest.device?.fingerprint !== before.device.fingerprint) return false;
    const result = await options.call("confirmCompanion", { body: { routeId: before.routeId, fingerprint: before.device.fingerprint, approved: chosen === accept } });
    if (!result.ok) throw new Error("Unavailable");
    return current(identity) && CompanionStatus.parse(result.value).state === "paired";
  };
  const stopView = () => { const old = view; view = undefined; if (old) { old.abort.abort(); old.panel.dispose(); } };
  const watch = async (shown: View) => {
    try {
      while (!shown.abort.signal.aborted && current(shown.identity) && Date.now() < shown.offer.expiresAt + 300_000) {
        const latest = await status();
        if (shown.abort.signal.aborted || !current(shown.identity) || latest.routeId !== shown.offer.routeId) break;
        if (latest.state === "pending") {
          const paired = await confirm(latest, shown.identity);
          if (shown.abort.signal.aborted || !current(shown.identity)) break;
          shown.complete = true; shown.panel.dispose();
          if (paired) void vscode.window.showInformationMessage(vscode.l10n.t("Phone paired. You can revoke access with Mermaide: Review Paired Phone."));
          return;
        }
        if (latest.state === "paired") { shown.complete = true; shown.panel.dispose(); return; }
        if (latest.state === "off") break;
        await delay(750, undefined, { signal: shown.abort.signal });
      }
    } catch { if (!shown.abort.signal.aborted && current(shown.identity)) void vscode.window.showErrorMessage(vscode.l10n.t("Phone pairing is unavailable. Check the relay and Core status.")); }
    finally { if (!shown.abort.signal.aborted) shown.panel.dispose(); }
  };
  const register = (name: string, run: () => Promise<unknown>) => disposables.push(vscode.commands.registerCommand(name, () => track(run().catch(() => { void vscode.window.showErrorMessage(vscode.l10n.t("The companion operation failed. Check the relay and Core status.")); }))));
  register("mermaide.companion.pair", async () => {
    if (pairing || view) return; pairing = true;
    const identity = options.identity();
    try {
      const old = await status(); if (!current(identity)) return;
      if (old.state !== "off") {
        const replace = vscode.l10n.t("Replace pairing");
        if (await vscode.window.showWarningMessage(vscode.l10n.t("Replace this workspace’s phone pairing? The existing phone loses access before the new relay is contacted."), { modal: true }, replace) !== replace || !current(identity)) return;
      }
      const relayUrl = await vscode.window.showInputBox({ title: vscode.l10n.t("Pair a phone"), prompt: vscode.l10n.t("Enter your self-hosted HTTPS relay origin. The relay can see connection metadata."), placeHolder: "https://relay.example", ignoreFocusOut: true });
      if (!relayUrl || !current(identity)) return;
      const result = await options.call("pairCompanion", { body: { relayUrl } }); if (!result.ok) throw new Error("Unavailable");
      const offer = CompanionPairResponse.parse(result.value).offer;
      if (!current(identity)) return;
      const qr = await toDataURL(JSON.stringify(offer), { errorCorrectionLevel: "M", margin: 4, width: 640 }); if (!current(identity)) return;
      const panel = vscode.window.createWebviewPanel("mermaide.companion.pairing", vscode.l10n.t("Pair a phone"), vscode.ViewColumn.Active, { enableScripts: false, enableCommandUris: false, localResourceRoots: [] });
      const shown: View = { panel, offer, identity, abort: new AbortController(), complete: false }; view = shown;
      panel.webview.html = companionMarkup({ qr, language: vscode.env.language ?? "en", title: vscode.l10n.t("Pair a phone"), relay: offer.relayUrl, relayLabel: vscode.l10n.t("Relay"), expiryLabel: vscode.l10n.t("Expires"), expiry: new Date(offer.expiresAt).toLocaleTimeString(), instructions: vscode.l10n.t("Scan with Mermaide Companion, then compare fingerprints in the desktop confirmation dialog. Keep this QR private."), alternative: vscode.l10n.t("Without a camera, run Mermaide: Copy Phone Pairing Code and paste it into the phone app."), status: vscode.l10n.t("Waiting for the phone. Closing this panel cancels an unconfirmed pairing."), qrLabel: vscode.l10n.t("Private phone pairing QR") });
      panel.onDidDispose(() => {
        shown.abort.abort(); if (view === shown) view = undefined;
        if (!shown.complete && current(identity)) void track((async () => { const latest = await status(); if (current(identity) && latest.routeId === offer.routeId && latest.state !== "paired") await options.call("revokeCompanion", { body: { routeId: offer.routeId } }); })()).catch(() => {});
      });
      void track(watch(shown));
    } finally { pairing = false; }
  });
  register("mermaide.companion.review", async () => {
    const identity = options.identity(), latest = await status(); if (!current(identity)) return;
    if (latest.state === "pending") { await confirm(latest, identity); return; }
    if (latest.state === "off") { void vscode.window.showInformationMessage(vscode.l10n.t("No phone is paired with this workspace.")); return; }
    const revoke = vscode.l10n.t("Revoke phone access");
    const selected = await vscode.window.showWarningMessage(vscode.l10n.t("Phone pairing: {0}", latest.device?.name ?? latest.state), { modal: true, detail: vscode.l10n.t("Relay: {0}. Fingerprint: {1}. Revocation blocks further phone access; already admitted Core work follows the normal session controls.", latest.relayUrl ?? "", latest.device?.fingerprint ?? "") }, revoke);
    if (selected === revoke && current(identity) && (await status()).routeId === latest.routeId) { await options.call("revokeCompanion", { body: { routeId: latest.routeId! } }); stopView(); void vscode.window.showInformationMessage(vscode.l10n.t("Phone access revoked.")); }
  });
  register("mermaide.companion.copyCode", async () => {
    const shown = view; if (!shown || !current(shown.identity) || Date.now() >= shown.offer.expiresAt) return;
    const copy = vscode.l10n.t("Copy pairing code");
    if (await vscode.window.showWarningMessage(vscode.l10n.t("Copy the private pairing credential? Paste it only into your Mermaide Companion app. Your system clipboard may sync to other devices."), { modal: true }, copy) !== copy || view !== shown || !current(shown.identity) || Date.now() >= shown.offer.expiresAt) return;
    await vscode.env.clipboard.writeText(JSON.stringify(shown.offer));
  });
  register("mermaide.companion.handoff", async () => {
    const id = options.selected(); if (!id) { void vscode.window.showInformationMessage(vscode.l10n.t("Open a saved session before sending it to your phone.")); return; }
    const result = await options.call("handoffCompanion", { body: { sessionId: id } }); if (!result.ok) throw new Error("Unavailable");
    void vscode.window.showInformationMessage(vscode.l10n.t("Session sent to the paired phone. Open the app to continue."));
  });
  return {
    handle(event: EventEnvelope): void {
      if (disposed || event.type !== "mermaide.companion.handoff" || typeof event.data !== "object" || event.data === null || !("sessionId" in event.data)) return;
      const id = SessionId.safeParse(event.data.sessionId); if (id.success) void track(options.open(id.data)).catch(() => {});
    },
    reset(): void { stopView(); },
    async idle(): Promise<void> { while (pending.size) await Promise.allSettled([...pending]); },
    dispose(): void { disposed = true; stopView(); disposables.splice(0).forEach(value => value.dispose()); },
  };
}
