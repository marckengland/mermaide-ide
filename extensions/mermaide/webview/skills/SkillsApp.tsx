import { useCallback, useEffect, useRef, useState } from "react";
import { ApplySkillUpdateResult, SkillInventory, SkillUpdatePlan, type PrepareSkillUpdate } from "@mermaide/protocol";
import type { HostChannel } from "../shared/host.ts";
import { t } from "../shared/l10n.ts";
import { SkillsView, type ReviewDecision } from "./SkillsView.tsx";
import { emptyDraft, prepareDraft, requestDraft, skillDraft, pearlDraft, type SkillDraft, type SkillsInitial } from "./model.ts";

export type { SkillsInitial } from "./model.ts";
export function SkillsApp({ host, initial }: { readonly host: HostChannel; readonly initial?: SkillsInitial }) {
  const [inventory, setInventory] = useState<SkillInventory | null>(null);
  const [draft, setDraft] = useState<SkillDraft>(() => initial?.source ? requestDraft({ ...(initial.kind ? { kind: initial.kind } : {}), operation: "install", source: initial.source }, emptyDraft()) : { ...emptyDraft(), ...(initial?.kind ? { kind: initial.kind } : {}) });
  const [plan, setPlan] = useState<SkillUpdatePlan | null>(null);
  const [busy, setBusy] = useState<"list" | "prepare" | "apply" | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const generation = useRef(0), listGeneration = useRef(0), initialized = useRef(false), applying = useRef(false);
  const invalidate = useCallback(() => { generation.current++; setPlan(null); setBusy((current) => current === "apply" ? current : null); }, []);
  const load = useCallback(async () => {
    const mine = ++listGeneration.current;
    const result = await host.call("listSkills", {}, SkillInventory);
    if (mine !== listGeneration.current) return;
    if (result.ok) {
      setInventory(result.value); setLoadError(null);
      if (!initialized.current) { initialized.current = true; const chosen = result.value.skills.find((skill) => skill.key === initial?.key); if (chosen) setDraft(skillDraft(chosen)); else { const pearl = result.value.pearls?.find(pearl => pearl.key === initial?.key); if (pearl) setDraft(pearlDraft(pearl)); } }
    } else setLoadError(result.error.message);
  }, [host, initial]);
  useEffect(() => { void load(); return () => { listGeneration.current++; generation.current++; }; }, [load]);
  useEffect(() => {
    const refresh = () => { if (!applying.current) invalidate(); void load(); };
    const stops = [host.onReset(refresh), host.onStatus((state) => { if (state.kind === "healthy") refresh(); }), host.subscribe(["mermaide.skills", "config.changed", "config.quarantined"], refresh)];
    return () => { for (const stop of stops) stop(); };
  }, [host, load, invalidate]);
  const edit = (patch: Partial<SkillDraft>) => { if (applying.current) return; invalidate(); setDraft((current) => ({ ...current, ...patch })); setActionError(null); setStatus(null); };
  const prepare = async (input?: PrepareSkillUpdate) => {
    if (applying.current) return;
    let body: PrepareSkillUpdate;
    try { body = input ?? prepareDraft(draft); } catch { setActionError(t("Complete the source, skill, activation, and operation fields before preparing a plan.")); return; }
    const mine = ++generation.current;
    setPlan(null); setActionError(null); setStatus(null); setBusy("prepare");
    if (input) setDraft((current) => requestDraft(input, current));
    const result = await host.call("prepareSkillUpdate", { body }, SkillUpdatePlan);
    if (mine !== generation.current) return;
    setBusy(null);
    if (result.ok) setPlan(result.value); else setActionError(result.error.message);
  };
  const refreshPlan = async () => {
    if (!plan || applying.current) return;
    const id = plan.id, mine = ++generation.current;
    setPlan(null); setBusy("prepare"); setActionError(null);
    const result = await host.call("getSkillUpdatePlan", { params: { id } }, SkillUpdatePlan);
    if (mine !== generation.current) return;
    setBusy(null);
    if (result.ok && result.value.id === id) setPlan(result.value); else setActionError(result.ok ? t("The Core returned another review plan.") : result.error.message);
  };
  const apply = async (decision: ReviewDecision) => {
    if (!plan || busy || applying.current || !plan.canApply) return;
    const mine = ++generation.current;
    setBusy("apply"); setActionError(null); setStatus(null); applying.current = true;
    const result = await host.call("applySkillUpdate", { params: { id: plan.id }, body: { approvalHash: plan.approvalHash, reviewed: true, resolveConflicts: decision.resolveConflicts, overrideBlocks: decision.overrideBlocks, ...(decision.reason ? { reason: decision.reason } : {}) } }, ApplySkillUpdateResult);
    applying.current = false;
    if (mine !== generation.current) return;
    setBusy(null); setPlan(null);
    if (result.ok && result.value.planId === plan.id) { setStatus(result.value.message); await load(); }
    else setActionError(result.ok ? t("The Core returned another applied plan.") : result.error.message);
  };
  return <SkillsView inventory={inventory} draft={draft} plan={plan} busy={busy} error={actionError ?? loadError} status={status} showReviews={initial?.section === "reviews"} onDraft={edit} onSelect={(key) => { if (applying.current) return; const skill = inventory?.skills.find((item) => item.key === key); const pearl = inventory?.pearls?.find(item => item.key === key); if (skill || pearl) { invalidate(); setDraft(skill ? skillDraft(skill) : pearlDraft(pearl!)); setActionError(null); } }} onPrepare={() => void prepare()} onPrepareRequest={(input) => void prepare(input)} onApply={(decision) => void apply(decision)} onRefresh={() => { if (applying.current) return; invalidate(); void load(); }} onRefreshPlan={() => void refreshPlan()} />;
}
