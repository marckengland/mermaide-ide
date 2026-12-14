import { useEffect, useId, useRef, useState } from "react";
import { ArtifactContent, ArtifactList, ArtifactResult, type Artifact, type SessionId } from "@mermaide/protocol";
import type { HostChannel } from "../shared/host.ts";
import { t } from "../shared/l10n.ts";
import { Markdown } from "./Markdown.tsx";
import { CodeBlock } from "./CodeBlock.tsx";
import { MermaidBlock } from "./MermaidBlock.tsx";

/** All content is inert: Markdown rejects HTML, Mermaid uses its guard, PNG never navigates. */
export function ArtifactPreview({ value }: { readonly value: ArtifactContent }) {
  const { artifact, content } = value;
  return <section className="artifact-preview" aria-label={t("Artifact preview")}>
    <h2>{artifact.title}</h2>
    {artifact.kind === "image" ? <img alt={artifact.title} src={`data:image/png;base64,${content}`} />
      : artifact.kind === "diagram" ? <MermaidBlock blockKey={artifact.id} source={content} closed />
      : artifact.kind === "code" ? <CodeBlock lang={artifact.language ?? "text"} code={content} closed />
      : <Markdown id={artifact.id} text={content} streaming={false} />}
  </section>;
}

export function Artifacts({ host, sessionId, healthy }: { readonly host: HostChannel; readonly sessionId: SessionId; readonly healthy: boolean }) {
  const kindId = useId(), contentId = useId();
  const [items, setItems] = useState<readonly Artifact[]>([]), [preview, setPreview] = useState<ArtifactContent>();
  const [error, setError] = useState<string>(), [revision, refresh] = useState(0), [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false), [saving, setSaving] = useState(false), [kind, setKind] = useState<"document" | "diagram" | "code" | "image">("document");
  const [title, setTitle] = useState(""), [content, setContent] = useState(""), [language, setLanguage] = useState("");
  const imageGeneration = useRef(0), imageReader = useRef<FileReader | undefined>(undefined);
  const readGeneration = useRef(0), mounted = useRef(true), replay = useRef<{ input: string; key: string } | undefined>(undefined);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; readGeneration.current++; imageGeneration.current++; imageReader.current?.abort(); }; }, []);
  useEffect(() => host.onReset(() => { readGeneration.current++; setPreview(undefined); setItems([]); refresh(n => n + 1); }), [host]);
  useEffect(() => {
    if (!healthy) { setItems([]); setPreview(undefined); readGeneration.current++; return; }
    let live = true;
    setLoading(true); setError(undefined);
    void host.call("listArtifacts", { params: { id: sessionId } }, ArtifactList).then(result => {
      if (!live) return; setLoading(false);
      if (result.ok && result.value.artifacts.every(item => item.sessionId === sessionId)) setItems(result.value.artifacts);
      else { setItems([]); setError(result.ok ? t("Artifact ownership could not be verified.") : result.error.message); }
    });
    const stop = host.subscribe(["session.artifacts"], event => { if (typeof event.data === "object" && event.data !== null && "sessionId" in event.data && event.data.sessionId === sessionId) refresh(n => n + 1); });
    return () => { live = false; stop(); };
  }, [host, sessionId, healthy, revision]);
  const open = async (artifact: Artifact) => {
    const generation = ++readGeneration.current;
    setPreview(undefined); setError(undefined);
    const result = await host.call("getArtifact", { params: { id: sessionId, artifact: artifact.id } }, ArtifactContent);
    if (!mounted.current || generation !== readGeneration.current) return;
    if (result.ok && result.value.artifact.sessionId === sessionId && result.value.artifact.id === artifact.id) setPreview(result.value);
    else setError(result.ok ? t("Artifact ownership could not be verified.") : result.error.message);
  };
  const save = async () => {
    const input = { kind, title, content, ...(kind === "code" && language ? { language } : {}) }, fingerprint = JSON.stringify(input);
    if (replay.current?.input !== fingerprint) replay.current = { input: fingerprint, key: crypto.randomUUID() };
    setSaving(true); setError(undefined);
    const result = await host.call("saveArtifact", { params: { id: sessionId }, body: { ...input, operationKey: replay.current.key } }, ArtifactResult);
    if (!mounted.current) return; setSaving(false);
    if (!result.ok) { setError(result.error.message); return; }
    if (result.value.artifact.sessionId !== sessionId) { setError(t("Artifact ownership could not be verified.")); return; }
    replay.current = undefined; setCreating(false); setContent(""); setTitle(""); refresh(n => n + 1); void open(result.value.artifact);
  };
  return <details className="artifacts" open>
    <summary>{t("Artifacts")} ({items.length})</summary>
    {error ? <p role="status">{error}</p> : null}
    {loading ? <p>{t("Loading artifacts…")}</p> : items.length === 0 ? <p>{t("No saved artifacts in this session.")}</p> : null}
    <ul>{items.map(item => <li key={item.id}><button type="button" onClick={() => void open(item)}>{item.title}</button> <small>{item.kind}</small></li>)}</ul>
    <button type="button" disabled={!healthy} onClick={() => setCreating(value => !value)} aria-expanded={creating}>{t("Save artifact")}</button>
    {creating ? <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <label>{t("Artifact title")}<input required maxLength={200} value={title} onChange={event => setTitle(event.target.value)} disabled={saving} /></label>
      <label htmlFor={kindId}>{t("Artifact kind")}</label><select id={kindId} value={kind} disabled={saving} onChange={event => { imageGeneration.current++; imageReader.current?.abort(); setKind(event.target.value as typeof kind); setContent(""); }}><option value="document">{t("Document")}</option><option value="diagram">{t("Diagram")}</option><option value="code">{t("Code")}</option><option value="image">{t("PNG")}</option></select>
      {kind === "code" ? <label>{t("Code language")}<input maxLength={40} pattern="[A-Za-z0-9_+\-]+" value={language} disabled={saving} onChange={event => setLanguage(event.target.value)} /></label> : null}
      {kind === "image" ? <label>{t("PNG image")}<input type="file" accept="image/png" disabled={saving} onChange={event => {
        const generation = ++imageGeneration.current; imageReader.current?.abort(); setContent("");
        const file = event.target.files?.[0]; if (!file) return;
        if (file.size > 4 * 1024 * 1024) { setError(t("PNG images must be at most 4 MiB.")); return; }
        const reader = new FileReader(); imageReader.current = reader; reader.onload = () => { if (mounted.current && generation === imageGeneration.current) setContent(String(reader.result).split(",")[1] ?? ""); }; reader.onerror = () => { if (mounted.current && generation === imageGeneration.current) setError(t("The image could not be read.")); }; reader.readAsDataURL(file);
      }} /></label> : <><label htmlFor={contentId}>{t("Artifact content")}</label><textarea id={contentId} required maxLength={256 * 1024} value={content} disabled={saving} onChange={event => setContent(event.target.value)} /></>}
      <button type="submit" disabled={saving || !healthy || !content || !title.trim()}>{saving ? t("Saving…") : t("Save to session")}</button>
    </form> : null}
    {preview ? <><button type="button" onClick={() => { readGeneration.current++; setPreview(undefined); }}>{t("Close preview")}</button>
      <button type="button" onClick={() => void host.openArtifact?.({ id: sessionId, artifact: preview.artifact.id }).then(result => { if (!result.ok) setError(result.error.message); })}>{t("Open beside chat")}</button>
      <ArtifactPreview value={preview} /></> : null}
  </details>;
}
