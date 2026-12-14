import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AccessibilityInfo, Alert, AppState, KeyboardAvoidingView, Platform, Pressable, SafeAreaView, ScrollView, StatusBar, StyleSheet, Text, TextInput, View, useColorScheme } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { decodePairingOffer, type CompanionSessionSnapshot } from "@mermaide/companion";
import { createNativeModel, nativePushRegistration, watchNotifications } from "./native.ts";
import type { CompanionModel } from "./model.ts";
import { t, type Message } from "./strings.ts";
import notices from "./notices.json";

type Palette = { background: string; surface: string; ink: string; secondary: string; border: string; accent: string; onAccent: string; error: string };
const light: Palette = { background: "#f7f7f8", surface: "#ffffff", ink: "#202124", secondary: "#55565b", border: "#777980", accent: "#006bbd", onAccent: "#ffffff", error: "#b3261e" };
const dark: Palette = { background: "#151719", surface: "#222529", ink: "#f6f6f6", secondary: "#c4c6ca", border: "#92969d", accent: "#8ab8ff", onAccent: "#151719", error: "#ffb4ab" };
const errors: Record<string, Message> = { pairing: "invalidPairing", storage: "storage", expired: "expired", offline: "offline", stale: "stale", invalid: "invalid", not_found: "notFound", not_paired: "notPaired", busy: "busy", unavailable: "unavailable" };
const kinds = { question: "question", permission: "permission", review: "review", budget: "budget", hook: "hook", task: "task", bugfix: "bugfix" } as const;
const statuses = { idle: "stateIdle", working: "stateWorking", awaiting_user: "stateAttention", awaiting_review: "stateReview", completed: "stateCompleted", failed: "stateFailed", interrupted: "stateInterrupted" } as const;
type Preview = CompanionSessionSnapshot["attention"][number];

function Action({ label, onPress, disabled = false, colors, primary = false }: { label: string; onPress: () => void; disabled?: boolean; colors: Palette; primary?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={({ pressed }) => [styles.action, { borderColor: colors.border, backgroundColor: primary ? colors.accent : colors.surface, opacity: disabled ? 0.5 : pressed ? 0.75 : 1 }]}><Text style={{ color: primary ? colors.onAccent : colors.ink, fontSize: 16, fontWeight: "600" }}>{label}</Text></Pressable>;
}
function Copy({ children, colors, heading = false, mono = false }: { children: ReactNode; colors: Palette; heading?: boolean; mono?: boolean }) {
  return <Text selectable accessibilityRole={heading ? "header" : undefined} style={[styles.text, { color: colors.ink }, heading && styles.heading, mono && styles.mono]}>{children}</Text>;
}
function AttentionCard({ preview, model, colors, busy }: { preview: Preview; model: CompanionModel; colors: Palette; busy: boolean }) {
  const [answer, setAnswer] = useState("");
  if (!preview.reviewable) return <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}><Copy colors={colors} heading>{t("attention")}</Copy><Copy colors={colors}>{t("needsDesktop")}</Copy><Action colors={colors} label={t("openDesktop")} disabled={busy} onPress={() => { void model.openDesktop(); }} /></View>;
  const card = preview.card;
  const send = async (optionId: string | null) => { const text = card.kind === "budget" ? optionId === "raise" ? answer : null : card.allowText && answer.trim() ? answer : null; if (await model.answer(preview, optionId, text)) setAnswer(""); };
  return <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
    <Copy colors={colors} heading>{t(kinds[card.kind])}</Copy><Copy colors={colors}>{card.summary}</Copy>
    {card.kind === "budget" && <View><Copy colors={colors}>{t("budgetSpent", `$${card.detail.spentUsd.toFixed(4)}`)}</Copy><Copy colors={colors}>{t("budgetProjected", card.detail.projectedUsd === null ? t("unknown") : `$${card.detail.projectedUsd.toFixed(4)}`)}</Copy><Copy colors={colors}>{t("budgetReservation", card.detail.reservationUsd == null ? t("unknown") : `$${card.detail.reservationUsd.toFixed(4)}`)}</Copy></View>}
    <Copy colors={colors}>{t("details")}</Copy><Copy colors={colors} mono>{JSON.stringify(card.detail, null, 2)}</Copy>
    {preview.changes && <View><Copy colors={colors} heading>{t("fullDiff")}</Copy>{preview.changes.files.map(file => <View key={file.path}><Copy colors={colors} mono>{file.path}</Copy>{file.hunks.map(hunk => <Copy key={hunk.id} colors={colors} mono>{`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${hunk.lines.join("\n")}`}</Copy>)}</View>)}</View>}
    {card.allowText && <View><Copy colors={colors}>{t(card.kind === "budget" ? "newLimit" : "answer")}</Copy><TextInput accessibilityLabel={t(card.kind === "budget" ? "newLimit" : "answer")} style={[styles.input, { color: colors.ink, borderColor: colors.border, backgroundColor: colors.background }]} value={answer} onChangeText={setAnswer} maxLength={8000} editable={!busy} multiline={card.kind !== "budget"} keyboardType={card.kind === "budget" ? "decimal-pad" : "default"} placeholder={card.kind === "budget" ? t("limitPlaceholder") : undefined} placeholderTextColor={colors.secondary} /></View>}
    {card.status === "pending" && card.options.map(option => <Action key={option.id} colors={colors} label={option.label} disabled={busy || card.kind === "budget" && option.id === "raise" && (!answer.trim() || !Number.isFinite(Number(answer)) || Number(answer) <= 0)} onPress={() => { void send(option.id); }} />)}
    {card.status === "pending" && card.allowText && card.kind !== "budget" && <Action colors={colors} label={t("sendAnswer")} disabled={busy || !answer.trim()} onPress={() => { void send(null); }} />}
  </View>;
}

export default function App() {
  const [model] = useState(createNativeModel), state = useSyncExternalStore(model.subscribe, model.getSnapshot), colors = useColorScheme() === "dark" ? dark : light;
  const [foreground, setForeground] = useState(AppState.currentState === "active"), [code, setCode] = useState(""), [reply, setReply] = useState(""), [scan, setScan] = useState(false), [localError, setLocalError] = useState<Message | null>(null), [showNotices, setShowNotices] = useState(false), [noticeIndex, setNoticeIndex] = useState<number | null>(null);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions(), scanned = useRef(false), route = useRef(state.link.routeId);
  useEffect(() => { void model.start(); const lifecycle = AppState.addEventListener("change", next => { setForeground(next === "active"); if (next === "active") void model.start(); else void model.pause(); }); const notifications = watchNotifications(routeId => { if (typeof routeId === "string" && routeId === model.state.link.routeId) void model.refresh(); }); return () => { lifecycle.remove(); notifications(); void model.close(); }; }, [model]);
  useEffect(() => { if (state.link.state === "paired") void model.refresh(); }, [model, state.link.state]);
  useEffect(() => { setReply(""); }, [state.activeSessionId]);
  useEffect(() => { if (route.current !== state.link.routeId) { route.current = state.link.routeId; setReply(""); setCode(""); setLocalError(null); } }, [state.link.routeId]);
  const error = localError ?? (state.error ? errors[state.error] ?? "unavailable" : state.link.error ? errors[state.link.error] ?? "unavailable" : null);
  useEffect(() => { if (error) AccessibilityInfo.announceForAccessibility(t(error)); }, [error]);
  const forget = () => Alert.alert(t("forgetTitle"), t("forgetDetail"), [{ text: t("cancel"), style: "cancel" }, { text: t("forget"), style: "destructive", onPress: () => { void model.forget(); } }]);
  const reviewCode = (text: string) => {
    setLocalError(null); let offer;
    try { offer = decodePairingOffer(text, { now: Date.now() }); } catch { setLocalError("invalidPairing"); return; }
    Alert.alert(t("reviewRelay"), t("relayNotice", offer.relayUrl), [{ text: t("cancel"), style: "cancel" }, { text: t("connect"), onPress: () => { void model.pair(text).then(saved => { if (saved) setCode(""); }); } }]);
  };
  const enableNotifications = async () => { const selectedRoute = state.link.routeId; setLocalError(null); try { const device = await nativePushRegistration(); if (model.state.link.routeId === selectedRoute && model.state.link.state === "paired") await model.registerPush(device); } catch { setLocalError("notificationsUnavailable"); } };
  const scanCode = async () => { setLocalError(null); const permission = cameraPermission?.granted ? cameraPermission : await requestCameraPermission(); if (!permission.granted) { setLocalError("cameraUnavailable"); return; } scanned.current = false; setScan(true); };
  if (!foreground) return <SafeAreaView style={[styles.root, { backgroundColor: colors.background }]}><Copy colors={colors}>{t("locked")}</Copy></SafeAreaView>;
  if (showNotices) return <SafeAreaView style={[styles.root, { backgroundColor: colors.background }]}><ScrollView contentContainerStyle={styles.container}><Copy colors={colors} heading>{t("notices")}</Copy><Action colors={colors} label={noticeIndex === null ? t("closeNotices") : t("allNotices")} onPress={() => { if (noticeIndex !== null) setNoticeIndex(null); else setShowNotices(false); }} />{noticeIndex === null ? notices.entries.map((entry, index) => <Action key={entry.identity} colors={colors} label={entry.identity} onPress={() => setNoticeIndex(index)} />) : <View><Copy colors={colors} heading>{notices.entries[noticeIndex]!.identity}</Copy>{notices.entries[noticeIndex]!.documents.map((document, index) => <View key={index}><Copy colors={colors}>{document.name}</Copy><Text selectable style={[styles.text, { color: colors.ink }]}>{document.text}</Text></View>)}</View>}</ScrollView></SafeAreaView>;
  if (scan) return <SafeAreaView style={[styles.root, { backgroundColor: colors.background }]}><CameraView style={styles.camera} facing="back" barcodeScannerSettings={{ barcodeTypes: ["qr"] }} onMountError={() => { setScan(false); setLocalError("cameraUnavailable"); }} onBarcodeScanned={result => { if (scanned.current) return; scanned.current = true; setScan(false); reviewCode(result.data); }} /><View style={styles.container}><Action colors={colors} label={t("cancelScan")} onPress={() => setScan(false)} /></View></SafeAreaView>;
  return <SafeAreaView style={[styles.root, { backgroundColor: colors.background }]}><StatusBar barStyle={colors === dark ? "light-content" : "dark-content"} /><KeyboardAvoidingView style={styles.root} behavior={Platform.OS === "ios" ? "padding" : undefined}><ScrollView contentContainerStyle={styles.container} contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled">
    <Copy colors={colors} heading>{t("app")}</Copy>
    {error && <Text accessibilityRole="alert" accessibilityLiveRegion="assertive" style={[styles.text, { color: colors.error }]}>{t(error)}</Text>}
    {state.notice && <Text accessibilityLiveRegion="polite" style={[styles.text, { color: colors.secondary }]}>{t(state.notice)}</Text>}
    {state.link.state === "unpaired" ? <View>
      <Copy colors={colors}>{t("pairInstructions")}</Copy><Action colors={colors} primary label={t("scan")} onPress={() => { void scanCode(); }} />
      <TextInput accessibilityLabel={t("pairingCode")} placeholder={t("pasteCode")} placeholderTextColor={colors.secondary} value={code} onChangeText={setCode} maxLength={8192} secureTextEntry autoCorrect={false} autoCapitalize="none" autoComplete="off" style={[styles.input, { color: colors.ink, borderColor: colors.border, backgroundColor: colors.surface }]} />
      <Action colors={colors} label={t("connect")} disabled={!code.trim()} onPress={() => reviewCode(code)} />
    </View> : state.link.state !== "paired" ? <View>
      <Copy colors={colors} heading>{t(state.link.state === "pending" ? "pending" : state.link.state === "connecting" ? "connecting" : "offline")}</Copy>
      {state.link.state === "pending" && state.link.device && <View><Copy colors={colors}>{t("compare")}</Copy><Text selectable accessibilityLabel={`${t("fingerprint")}: ${state.link.device.fingerprint.split("").join(" ")}`} style={[styles.fingerprint, { color: colors.ink }]}>{state.link.device.fingerprint.match(/.{4}/g)!.join(" ")}</Text></View>}
      <Copy colors={colors}>{state.link.relayUrl}</Copy><Action colors={colors} label={t("reconnect")} onPress={() => { void model.start(); }} /><Action colors={colors} label={t("forget")} onPress={forget} />
    </View> : <View>
      <Copy colors={colors}>{t("connected")}</Copy>
      {state.handoff && <View style={[styles.card, { borderColor: colors.border, backgroundColor: colors.surface }]}><Copy colors={colors}>{t("handoffOffer")}</Copy><Action colors={colors} label={t("openHandoff")} disabled={state.busy} onPress={() => { if (state.handoff) void model.select(state.handoff); }} /></View>}
      <Action colors={colors} label={t("refresh")} disabled={state.busy} onPress={() => { setLocalError(null); void model.refresh(); }} />
      {!state.activeSessionId ? <View><Copy colors={colors} heading>{t("sessions")}</Copy>
        {state.sessions.sessions.length === 0 && <Copy colors={colors}>{t("noSessions")}</Copy>}
        {state.sessions.sessions.map(session => <Pressable key={session.id} accessibilityRole="button" accessibilityLabel={`${session.title}, ${t(statuses[session.status])}`} onPress={() => { void model.select(session.id); }} style={[styles.card, { borderColor: colors.border, backgroundColor: colors.surface }]}><Copy colors={colors} heading>{session.title}</Copy><Copy colors={colors}>{t(statuses[session.status])}</Copy><Copy colors={colors} mono>{t("sessionId", session.id)}</Copy></Pressable>)}
        {state.sessions.cursor && <Action colors={colors} label={t("nextSessions")} onPress={() => { void model.sessions(state.sessions.cursor!); }} />}{state.page && <Action colors={colors} label={t("newestSessions")} onPress={() => { void model.sessions(); }} />}
        <Action colors={colors} label={t("enableNotifications")} disabled={state.busy} onPress={() => { void enableNotifications(); }} /><Action colors={colors} label={t("forget")} disabled={state.busy} onPress={forget} />
      </View> : <View>
        <Action colors={colors} label={t("sessions")} disabled={state.busy} onPress={() => model.back()} />
        <Copy colors={colors} mono>{t("sessionId", state.activeSessionId)}</Copy>
        {state.loading && <Copy colors={colors}>{t("loading")}</Copy>}
        {state.session && <View><Copy colors={colors} heading>{state.session.session.title}</Copy>
          {state.session.history.messages.map(message => <View key={`${message.turnId}:${message.ordinal}`} style={[styles.card, { borderColor: colors.border, backgroundColor: colors.surface }]}><Copy colors={colors} heading>{t(message.role === "user" ? "you" : "assistant")}</Copy><Copy colors={colors}>{message.text}</Copy>{message.truncated && <Copy colors={colors}>{t("shortened")}</Copy>}</View>)}
          {state.session.history.before !== null && <Action colors={colors} label={t("older")} disabled={state.busy || state.loading} onPress={() => { void model.history(state.session!.history.before!); }} />}
          <Action colors={colors} label={t("latest")} disabled={state.busy || state.loading} onPress={() => { void model.history(); }} />
          {state.session.attention.map(preview => <AttentionCard key={preview.reviewable ? `${preview.card.id}:${preview.reviewDigest}` : preview.id} preview={preview} model={model} colors={colors} busy={state.busy} />)}
          {state.session.moreAttention && <Copy colors={colors}>{t("moreAttention")}</Copy>}
          <Copy colors={colors}>{t("reply")}</Copy><TextInput accessibilityLabel={t("reply")} style={[styles.input, styles.composer, { color: colors.ink, borderColor: colors.border, backgroundColor: colors.surface }]} multiline value={reply} maxLength={8000} onChangeText={setReply} editable={!state.busy} />
          <Copy colors={colors}>{t("replyLimit")}</Copy><Action colors={colors} primary label={t("send")} disabled={state.busy || !reply.trim()} onPress={() => { const sent = reply; void model.reply(sent).then(accepted => { if (accepted) setReply(current => current === sent ? "" : current); }); }} />
          <Action colors={colors} label={t("openDesktop")} disabled={state.busy} onPress={() => { void model.openDesktop(); }} />
          <Action colors={colors} label={t("end")} disabled={state.busy} onPress={() => Alert.alert(t("end"), t("endDetail"), [{ text: t("cancel"), style: "cancel" }, { text: t("end"), style: "destructive", onPress: () => { void model.endSession(); } }])} />
        </View>}
      </View>}
    </View>}
  <Action colors={colors} label={t("notices")} onPress={() => setShowNotices(true)} />
  </ScrollView></KeyboardAvoidingView></SafeAreaView>;
}
const styles = StyleSheet.create({ root: { flex: 1 }, container: { padding: 20, paddingBottom: 48, paddingTop: Platform.OS === "android" ? (StatusBar.currentHeight ?? 0) + 20 : 20, gap: 12 }, text: { fontSize: 17, lineHeight: 25, marginBottom: 12 }, heading: { fontSize: 23, lineHeight: 30, fontWeight: "600" }, mono: { fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace", fontSize: 14, lineHeight: 21 }, card: { padding: 16, borderWidth: 1, borderRadius: 10, marginVertical: 10 }, action: { minHeight: 48, borderWidth: 1, borderRadius: 8, justifyContent: "center", alignItems: "center", padding: 12, marginVertical: 6 }, input: { borderWidth: 1, borderRadius: 8, padding: 12, minHeight: 48, fontSize: 17, marginVertical: 8 }, composer: { minHeight: 100, textAlignVertical: "top" }, fingerprint: { fontSize: 24, fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace", marginVertical: 24 }, camera: { flex: 1 } });
