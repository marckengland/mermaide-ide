import { createElement as h, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Box, Text, render, useApp, useInput } from "ink";
import { terminalText } from "./terminal-text.ts";
import { TerminalModel, transcriptLines } from "./terminal-model.ts";

function TerminalScreen({ model }: { model: TerminalModel }) {
  const state = useSyncExternalStore(model.subscribe, model.snapshot), { exit } = useApp();
  const [input, setInput] = useState(""), [scroll, setScroll] = useState(0), [selected, setSelected] = useState(0), [error, setError] = useState<string | null>(null);
  const inputRef = useRef("");
  const changeInput = (next: string | ((value: string) => string)) => { inputRef.current = typeof next === "function" ? next(inputRef.current) : next; setInput(inputRef.current); };
  const [size, setSize] = useState({ rows: process.stdout.rows || 24, columns: process.stdout.columns || 80 });
  useEffect(() => { const resize = () => setSize({ rows: process.stdout.rows || 24, columns: process.stdout.columns || 80 }); process.stdout.on("resize", resize); return () => { process.stdout.removeListener("resize", resize); }; }, []);
  const menu = input.startsWith("/") && !/\s/.test(input) ? state.commands.filter((command) => command.name.startsWith(input.slice(1).toLowerCase())) : [];
  const card = state.attention[0]; const visibleRows = Math.max(5, size.rows - 6), width = Math.max(25, size.columns - 2);
  useInput((text, key) => {
    const input = inputRef.current;
    if (key.ctrl && text === "d") { exit(); return; }
    if (key.ctrl && text === "c") { void model.cancel().then((cancelled) => { if (!cancelled) exit(); }).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : "Cancellation failed.")); return; }
    if (key.ctrl && text === "r") { setScroll(0); void model.diff(); return; }
    if (key.pageUp) { setScroll((current) => current + visibleRows); return; }
    if (key.pageDown) { setScroll((current) => Math.max(0, current - visibleRows)); return; }
    if (key.escape) { changeInput(""); setSelected(0); setError(null); return; }
    if (key.upArrow && menu.length) { setSelected((current) => Math.max(0, current - 1)); return; }
    if (key.downArrow && menu.length) { setSelected((current) => Math.min(menu.length - 1, current + 1)); return; }
    if (key.tab && menu.length) { changeInput("/" + menu[Math.min(selected, menu.length - 1)]!.name + " "); return; }
    if (key.return || text.endsWith("\r") && !text.includes("\n")) {
      if (!key.return) changeInput((current) => current + terminalText(text.slice(0, -1)));
      const input = inputRef.current;
      if (state.busy || !input.trim()) return;
      if (menu.length && !menu.some((command) => "/" + command.name === input)) { changeInput("/" + menu[Math.min(selected, menu.length - 1)]!.name + " "); return; }
      const submitted = input; changeInput(""); setError(null); setScroll(0);
      void (card ? model.answer(submitted) : model.submit(submitted)).catch((failure: unknown) => { if (!inputRef.current) changeInput(submitted); setError(failure instanceof Error ? failure.message : "The action failed."); }); return;
    }
    if (key.backspace || key.delete) { changeInput((current) => [...current].slice(0, -1).join("")); setSelected(0); return; }
    if (!key.ctrl && !key.meta && text) { changeInput((current) => (current + terminalText(text)).slice(0, 100_000)); setSelected(0); }
  });
  const lines = transcriptLines(state);
  if (state.output) lines.push("", "Command output", terminalText(state.output));
  if (state.error || error) lines.push("", "Error: " + terminalText(error ?? state.error ?? ""));
  if (card) {
    lines.push("", "Attention: " + card.kind, terminalText(card.summary));
    const detail = terminalText(JSON.stringify(card.detail, null, 2)); lines.push(detail.slice(0, 20_000)); if (detail.length > 20_000) lines.push("[Attention detail preview truncated.]");
    for (let index = 0; index < card.options.length; index++) lines.push("[" + (index + 1) + "] " + terminalText(card.options[index]!.label) + " (" + card.options[index]!.id + ")");
    lines.push(card.allowText ? "Enter an option number or a text answer." : "Enter an option number or id. No option is selected automatically.");
  }
  if (menu.length) { lines.push("", "Slash commands"); for (let index = 0; index < menu.length; index++) { const command = menu[index]!; lines.push((index === Math.min(selected, menu.length - 1) ? "> " : "  ") + "/" + command.name + " [" + command.source + "] " + command.description); } }
  const wrapped = lines.flatMap((line) => terminalText(line).split("\n").flatMap((part) => { const result: string[] = []; for (let offset = 0; offset < part.length; offset += width) result.push(part.slice(offset, offset + width)); return result.length ? result : [""]; }));
  const end = Math.max(0, wrapped.length - scroll), shown = wrapped.slice(Math.max(0, end - visibleRows), end);
  const turn = state.turns.at(-1);
  return h(Box, { flexDirection: "column" },
    h(Text, { bold: true, color: "cyan" }, "Mermaide · " + (state.session?.id ?? "connecting")),
    h(Text, { dimColor: true }, (state.connected ? "Connected" : "Reconnecting") + " · " + (turn?.state ?? "ready") + " · " + state.usage),
    h(Box, { flexDirection: "column", height: visibleRows }, h(Text, null, shown.join("\n") || "Send a message, or type / for built-in commands.")),
    h(Text, { color: card ? "yellow" : "green" }, (state.busy ? "… " : card ? "Answer> " : "> ") + terminalText(input).slice(-Math.max(20, width - 10))),
    h(Text, { dimColor: true }, "Enter send · Tab complete · PgUp/PgDn scroll · Ctrl+R diff · Ctrl+C cancel/quit · Ctrl+D disconnect"));
}

export async function runTui(model: TerminalModel): Promise<void> {
  // The CLI admits this entry point only on a TTY. Ink's CI heuristic would hide live updates.
  const screen = render(h(TerminalScreen, { model }), { interactive: true, exitOnCtrlC: false, patchConsole: false });
  try { await screen.waitUntilExit(); } finally { screen.unmount(); }
}
