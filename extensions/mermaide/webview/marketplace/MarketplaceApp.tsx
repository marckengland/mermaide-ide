import { useCallback, useEffect, useRef, useState } from "react";
import { MarketplaceList, MarketplaceItem, MarketplaceReview, MarketplaceApplied, MarketplaceReport, MarketplaceKind, type MarketplaceItem as Item, type MarketplaceReview as Review, type PrepareMarketplace } from "@mermaide/protocol";
import type { HostChannel } from "../shared/host.ts";
import { t } from "../shared/l10n.ts";
function Capabilities({ value }: { value: Review["capabilities"] }) {
 if (value === null) return <p>{t("Native editor authority; Mermaide capability isolation is unavailable.")}</p>;
 const rows = [...(value.fs?.read ?? []).map(value => [t("Read files"), value]), ...(value.fs?.write ?? []).map(value => [t("Write files"), value]), ...(value.network ?? []).map(value => [t("Network"), value]), ...(value.shell ?? []).map(value => [t("Shell commands"), value]), ...(value.secrets ?? []).map(value => [t("Named secrets"), value])];
 return rows.length ? <ul>{rows.map(([kind, text], index) => <li key={index}><strong>{kind}:</strong> <code>{text}</code></li>)}</ul> : <p>{t("No capabilities declared.")}</p>;
}
export function MarketplaceApp({ host }: { readonly host: HostChannel }) {
 const [query, setQuery] = useState(""), [kind, setKind] = useState("all"), [report, setReport] = useState<ReturnType<typeof MarketplaceList.parse>>(), [selected, setSelected] = useState<Item | null>(null), [version, setVersion] = useState(""), [review, setReview] = useState<Review | null>(null), [consent, setConsent] = useState(false), [loading, setLoading] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(""), [message, setMessage] = useState(""), [detailsLoading, setDetailsLoading] = useState(false);
 const epoch = useRef(0), loadSerial = useRef(0), selectSerial = useRef(0), selection = useRef<Item | null>(null), search = useRef({ query: "", kind: "all" }), mutation = useRef(false), mutationSerial = useRef(0);
 search.current = { query, kind };
 const choose = (item: Item | null) => { selection.current = item; setSelected(item); setVersion(item?.version ?? ""); setReview(null); setConsent(false); setDetailsLoading(false); selectSerial.current++; };
 const load = useCallback(async (offset = 0) => {
  const current = epoch.current, serial = ++loadSerial.current, filter = search.current; setLoading(true); setError("");
  const result = await host.call("listMarketplace", { query: { ...filter, offset } }, MarketplaceList);
  if (current !== epoch.current || serial !== loadSerial.current) return;
  setLoading(false);
  if (!result.ok) { setError(result.error.message); if (!offset) setReport(undefined); return; }
  setReport(previous => offset && previous ? { ...result.value, items: [...previous.items, ...result.value.items.filter(item => !previous.items.some(old => old.id === item.id))] } : result.value);
  if (!offset) { const next = result.value.items.find(item => item.id === selection.current?.id) ?? null; choose(next); }
 }, [host]);
 useEffect(() => {
  void load();
  const reset = host.onReset(() => { epoch.current++; selectSerial.current++; mutationSerial.current++; mutation.current = false; setBusy(false); choose(null); setReport(undefined); setMessage(""); void load(); });
  return () => { epoch.current++; reset(); };
 }, [host, load]);
 const inspect = async (item: Item, requested = item.version, force = false) => {
  choose(item); setVersion(requested); setError("");
  if (item.source !== "editor" && !force) return;
  setDetailsLoading(true);
  const current = epoch.current, serial = selectSerial.current;
  const result = await host.call("getMarketplaceItem", { query: { id: item.id, version: requested } }, MarketplaceItem);
  if (current !== epoch.current || serial !== selectSerial.current) return;
  setDetailsLoading(false);
  if (result.ok && result.value.id === item.id && result.value.version === requested) { const next = { ...result.value, installed: item.installed }; selection.current = next; setSelected(next); }
  else { setVersion(item.version); setError(result.ok ? t("The selected version changed. Select it again.") : result.error.message); }
 };
 const prepare = async (operation: PrepareMarketplace["operation"]) => {
  const item = selection.current; if (!item || mutation.current || detailsLoading || item.version !== version && !["enable", "disable", "remove"].includes(operation)) return;
  mutation.current = true; setBusy(true); setError(""); setMessage(""); setReview(null); setConsent(false);
  const current = epoch.current, serial = selectSerial.current, operationSerial = ++mutationSerial.current;
  const result = await host.call("prepareMarketplace", { body: { id: item.id, operation, version: ["enable", "disable", "remove"].includes(operation) ? item.installed?.version ?? version : version } }, MarketplaceReview);
  if (operationSerial === mutationSerial.current) { mutation.current = false; setBusy(false); }
  if (current !== epoch.current || serial !== selectSerial.current) return;
  if (result.ok) setReview(result.value); else setError(result.error.message);
 };
 const apply = async () => {
  if (!review || !consent || mutation.current || review.expiresAt <= Date.now()) return;
  const current = epoch.current; mutation.current = true; setBusy(true); setError("");
  const result = await host.call("applyMarketplace", { body: { review: review.id, digest: review.digest, reviewed: true } }, MarketplaceApplied);
  if (current !== epoch.current) return;
  mutation.current = false; setBusy(false); setReview(null); setConsent(false);
  if (!result.ok) setError(result.error.message); else { setMessage(result.value.message); await load(); }
 };
 const refresh = async () => {
  if (mutation.current) return; const current = epoch.current; mutation.current = true; setBusy(true); setError("");
  const result = await host.call("refreshMarketplace", { body: {} }, MarketplaceList);
  if (current !== epoch.current) return; mutation.current = false; setBusy(false); if (!result.ok) setError(result.error.message); await load();
 };
 const reportSelected = async () => {
  if (!selected || mutation.current) return; const current = epoch.current; mutation.current = true; setBusy(true);
  const result = await host.call("reportMarketplace", { body: { id: selected.id, version: selected.installed?.version ?? version } }, MarketplaceReport);
  if (current !== epoch.current) return; mutation.current = false; setBusy(false); if (!result.ok) setError(result.error.message); else setMessage(result.value.notice);
 };
 const changeFilter = (value: string) => { setKind(value); search.current = { query, kind: value }; choose(null); void load(); };
 const canInstall = !detailsLoading && selected?.version === version && selected?.compatible && (selected.source === "editor" || report?.registry.fresh);
 return <main className="marketplace"><h1>{t("Marketplace")}</h1><p className="hint">{t("Mermaide packages and Open VSX editor extensions, with separate trust and execution boundaries.")}</p>
  <form className="toolbar" onSubmit={event => { event.preventDefault(); choose(null); void load(); }}>
   <label>{t("Search Marketplace")}<input type="search" value={query} onChange={event => setQuery(event.target.value)} disabled={busy} /></label>
   <label>{t("Package kind")}<select value={kind} onChange={event => changeFilter(event.target.value)} disabled={busy}><option value="all">{t("All kinds")}</option><option value="installed">{t("Installed")}</option>{MarketplaceKind.options.map(value => <option key={value} value={value}>{value}</option>)}</select></label>
   <button type="submit" disabled={busy}>{t("Search")}</button><button type="button" onClick={() => void refresh()} disabled={busy || loading}>{t("Check updates")}</button>
  </form>
  {error && <p role="alert">{error}</p>}<p role="status" aria-live="polite">{busy ? t("Applying or reviewing the requested change…") : loading ? t("Loading Marketplace…") : message || (report ? t("{0} results loaded.", report.items.length) : "")}</p>
  {report?.registry.error && <p role="status">{report.registry.error}</p>}{report?.editorError && <p role="status">{report.editorError}</p>}
  {report && !report.registry.fresh && <p className="hint">{t("Signed registry metadata is unavailable or expired. Package activation waits for a fresh check.")}</p>}
  <div className="marketplace-columns"><section aria-label={t("Marketplace results")}><h2>{t("Results")}</h2>
   {report?.items.length === 0 && !loading && <p>{t("No matching packages or editor extensions.")}</p>}
   <ul className="marketplace-results">{report?.items.map(item => <li key={item.id}><button type="button" className="marketplace-result" aria-pressed={selected?.id === item.id} disabled={busy} onClick={() => void inspect(item)} aria-label={t("{0}/{1} · {2}", item.publisher, item.name, item.source === "package" ? t("Mermaide package") : t("Editor extension"))}><strong>{item.publisher}/{item.name}</strong><span>{item.source === "package" ? t("Mermaide package") : t("Editor extension")} · {item.kind} · {item.version}</span><span>{item.description}</span>{item.installed && <span>{item.installed.enabled ? t("Installed") : t("Disabled")} · {item.installed.version}</span>}</button></li>)}</ul>
   {report?.nextOffset !== null && report?.nextOffset !== undefined && <button type="button" disabled={busy || loading} onClick={() => void load(report.nextOffset!)}>{t("Load more results")}</button>}
  </section><section aria-label={t("Selected package")}><h2>{t("Details")}</h2>{selected ? <>
   <h3>{selected.publisher}/{selected.name}</h3><p>{selected.description}</p>{detailsLoading ? <p role="status">{t("Loading selected version…")}</p> : <dl><dt>{t("Publisher verification")}</dt><dd>{selected.verified ? selected.verifiedDomain ? t("Verified domain: {0}", selected.verifiedDomain) : t("Open VSX namespace membership verified") : t("Unverified")}</dd><dt>{t("Installs or downloads")}</dt><dd>{selected.installCount === null ? t("Unknown") : selected.installCount.toLocaleString()}</dd><dt>{t("Mermaide scan")}</dt><dd>{selected.scan === "passed" ? t("Passed for these exact bytes") : t("Unavailable for editor extensions")}</dd><dt>{t("License")}</dt><dd>{selected.license ?? t("Not reported")}</dd></dl>}
   <label>{t("Version")}<select value={version} disabled={busy || !!review} onChange={event => void inspect(selected, event.target.value, true)}>{selected.versions.map(value => <option key={value}>{value}</option>)}</select></label>
   {selected.installed?.reason && <p role="status">{selected.installed.reason}</p>}
   <div className="toolbar marketplace-actions">{!selected.installed ? <button type="button" disabled={busy || !canInstall} onClick={() => void prepare("install")}>{t("Install")}</button> : <>
    {selected.installed.updateAvailable && <button type="button" disabled={busy || !canInstall} onClick={() => void prepare("update")}>{t("Update")}</button>}
    <button type="button" disabled={busy || detailsLoading || !selected.installed.enabled && !canInstall && selected.source !== "editor"} onClick={() => void prepare(selected.installed!.enabled ? "disable" : "enable")}>{selected.installed.enabled ? t("Disable") : t("Enable")}</button><button type="button" disabled={busy || detailsLoading} onClick={() => void prepare("remove")}>{t("Remove")}</button>
   </>}<button type="button" disabled={busy || detailsLoading} onClick={() => void reportSelected()}>{t("Report package")}</button></div>
   {!detailsLoading && <><h3>{t("Declared capabilities")}</h3><Capabilities value={selected.capabilities}/><h3>{t("Changelog")}</h3><pre className="marketplace-text">{selected.changelog ?? t("Not reported")}</pre></>}
  </> : <p>{t("Select a result to inspect its source, capabilities and installation state.")}</p>}</section></div>
  {review && <section className="marketplace-review" aria-labelledby="marketplace-review-title"><h2 id="marketplace-review-title">{t("Review installation change")}</h2><p><strong>{review.target} · {review.version} · {review.operation}</strong></p>{review.warning && <p>{review.warning}</p>}<p>{t("Archive digest: {0}", review.archiveDigest ?? t("Native editor installation"))}</p><Capabilities value={review.capabilities}/>{review.added.length > 0 && <><h3>{t("Additional capabilities")}</h3><ul>{review.added.map((value, index) => <li key={index}>{value.kind}: <code>{value.value}</code></li>)}</ul></>}
   <label className="marketplace-consent"><input type="checkbox" checked={consent} disabled={busy} onChange={event => setConsent(event.target.checked)}/>{t("I reviewed this exact version and its authority")}</label><div className="toolbar"><button type="button" disabled={busy || !consent} onClick={() => void apply()}>{t("Confirm change")}</button><button type="button" disabled={busy} onClick={() => { setReview(null); setConsent(false); }}>{t("Cancel review")}</button></div>
  </section>}
 </main>;
}
