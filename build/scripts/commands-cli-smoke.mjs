import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Actual packaged Core, slash catalogue and private-IPC session handoff through the native terminal. */
export async function verifyCommandsAndCli({ workbench, check, waitFor, runCommand, connectWebview, mouseClick, platform, corePid, dataDir, modelCalls, artifacts }) {
  await runCommand(workbench, "Mermaide: Focus on Chat View");
  const chat = await waitFor(() => connectWebview(workbench.port, "Chat"), 30000);
  check(Boolean(chat), "packaged slash commands can reach the chat sidebar"); if (!chat) return;
  try {
    const setDraft = async (text) => chat.evaluate(`(() => { const box = document.querySelector("textarea.composer-input"); box.focus(); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(text)}); box.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    const send = async (text) => { await setDraft(text); await chat.evaluate('document.querySelector("textarea.composer-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))'); };
    await setDraft("/");
    const listed = await waitFor(() => chat.evaluate('document.querySelectorAll(' + JSON.stringify('[aria-label="Commands"] [role="option"]') + ').length === 15 || null'), 10000);
    check(Boolean(listed), "the packaged composer discovers all 15 built-ins from Core with their descriptions");
    const sources = await chat.evaluate('[...document.querySelectorAll(' + JSON.stringify('[aria-label="Commands"] [role="option"]') + ')].every((node) => node.textContent.includes("Built-in"))');
    check(Boolean(sources), "the packaged command menu shows built-in provenance");
    const callsBeforeContext = modelCalls();
    await send("/context ");
    check(Boolean(await waitFor(() => chat.evaluate('document.querySelector(".command-output")?.textContent?.includes("sections") || null'), 15000)) && modelCalls() === callsBeforeContext, "the packaged /context command shows the shared Core context result without a model turn");
    const before = await chat.evaluate('document.querySelector(".session-tab[aria-selected=true]")?.id ?? null');
    await send("/new ");
    const selected = await waitFor(() => chat.evaluate(`(() => { const tab = document.querySelector(".session-tab[aria-selected=true]"); return tab?.id && tab.id !== ${JSON.stringify(before)} && document.querySelectorAll("[role=feed] article").length === 0 ? tab.id : null; })()`), 15000);
    check(Boolean(selected), "the packaged /new command selects its newly persisted session"); if (!selected) return;
    const sessionId = selected.replace(/^session-tab-/, ""); const pid = corePid(dataDir);
    const openInCli = '[...document.querySelectorAll(".session-tools button")].find((node) => node.textContent.trim() === "Open in CLI")?.click()';
    if (platform === "win32") {
      const callsBeforeHandoff = modelCalls();
      const terminalCount = 'document.querySelectorAll(".xterm-helper-textarea").length';
      const terminalsBefore = await workbench.evaluate(terminalCount);
      await chat.evaluate(openInCli);
      const refused = await waitFor(() => chat.evaluate('document.querySelector(".chat-notice[role=alert]")?.textContent?.includes("Open in CLI is not supported on Windows yet.") || null'), 20000);
      check(Boolean(refused), "packaged Windows displays the private CLI handoff refusal");
      const terminalsAfter = await workbench.evaluate(terminalCount);
      const selectedAfter = await chat.evaluate('document.querySelector(".session-tab[aria-selected=true]")?.id ?? null');
      check(
        typeof terminalsBefore === "number" && terminalsAfter === terminalsBefore &&
        typeof pid === "number" && corePid(dataDir) === pid && selectedAfter === selected &&
        modelCalls() === callsBeforeHandoff,
        "refused Windows CLI handoff preserves the terminal count, owning Core, selected session and zero provider calls",
      );
      return;
    }
    await chat.evaluate(openInCli);
    const terminal = await waitFor(() => workbench.evaluate('document.querySelector(".terminal .xterm-helper-textarea") || document.querySelector(".xterm-helper-textarea") ? true : null'), 20000);
    check(Boolean(terminal), "Open in CLI creates the packaged integrated terminal"); if (!terminal) return;
    // On Linux the isolated profile uses xterm's DOM renderer instead of changing accessibility mode.
    const rows = platform === "linux" ? ".xterm-rows" : ".xterm-accessibility-tree";
    if (platform !== "linux" && !(await workbench.evaluate('Boolean(document.querySelector(".xterm-accessibility-tree"))'))) await runCommand(workbench, "Toggle Screen Reader Accessibility Mode");
    const ready = await waitFor(() => workbench.evaluate(`(() => { const text = document.querySelector(${JSON.stringify(rows)})?.textContent?.replaceAll(String.fromCharCode(160), " ") ?? ""; return text.includes(${JSON.stringify("Mermaide · " + sessionId)}) && text.includes("Connected") ? true : null; })()`), 20000);
    if (!ready) {
      const state = await workbench.evaluate(`({ expectedSession: ${JSON.stringify(sessionId)}, focus: document.activeElement?.className, palette: document.querySelector(".quick-input-widget input")?.value, rows: [...document.querySelectorAll(".quick-input-widget .monaco-list-row")].slice(0, 4).map((node) => node.getAttribute("aria-label")), accessibility: [...document.querySelectorAll(".xterm-accessibility-tree")].map((node) => ({ text: node.textContent, html: node.innerHTML.slice(0, 8000) })), terminals: [...document.querySelectorAll(".terminal")].map((node) => ({ text: node.textContent?.slice(0, 12000), html: node.innerHTML.slice(0, 2000) })), notifications: [...document.querySelectorAll(".notification-list-item")].map((node) => node.textContent) })`);
      console.log(`[commands-cli-smoke] readiness: ${JSON.stringify(state)}`);
      if (artifacts) { writeFileSync(join(artifacts, "commands-cli-readiness.json"), JSON.stringify(state, null, 2)); const screenshot = await workbench.screenshot(); if (screenshot) writeFileSync(join(artifacts, "commands-cli-readiness.png"), Buffer.from(screenshot, "base64")); }
    }
    check(Boolean(ready), "the packaged CLI renders its connected session before accepting the smoke prompt"); if (!ready) return;
    if (platform === "linux") await mouseClick(workbench, 'document.querySelector(".terminal .xterm-screen")');
    else await workbench.evaluate('document.querySelector(".xterm-helper-textarea")?.focus()');
    const inputFocus = await waitFor(() => workbench.evaluate('document.activeElement?.matches(".xterm-helper-textarea") || false'), 5000);
    if (!inputFocus) {
      const focus = await workbench.evaluate('document.activeElement?.className ?? "unknown"');
      check(false, `the packaged CLI terminal receives keyboard focus (active element: ${focus})`);
      return;
    }
    const callsBeforePrompt = modelCalls();
    const keyEvent = async (params) => {
      if (await workbench.call("Input.dispatchKeyEvent", params) === undefined) {
        throw new Error("The workbench stopped accepting packaged CLI key events.");
      }
    };
    // xterm consumes keyboard events; bulk insertText only changes its hidden textarea.
    const enter = async text => {
      for (const character of text) {
        await keyEvent({ type: "keyDown", key: character, text: character });
        await keyEvent({ type: "keyUp", key: character });
      }
      for (const type of ["keyDown", "keyUp"]) await keyEvent({ type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}) });
    };
    await enter("CLI handoff smoke message");
    const continued = await waitFor(async () => {
      const freshReply = await chat.evaluate('(() => { const feed = document.querySelector("[role=feed]")?.textContent ?? ""; return feed.includes("CLI handoff smoke message") && feed.includes("Edited review/demo.txt.") ? true : null; })()');
      return freshReply && modelCalls() > callsBeforePrompt ? true : null;
    }, 30000);
    const after = await chat.evaluate('document.querySelector(".session-tab[aria-selected=true]")?.id ?? null');
    if (!continued || after !== selected || corePid(dataDir) !== pid) {
      const state = { expectedSession: sessionId, selectedBefore: selected, selectedAfter: after, pidBefore: pid, pidAfter: corePid(dataDir), modelCallsBefore: callsBeforePrompt, modelCallsAfter: modelCalls(), inputFocus, native: await workbench.evaluate('({ focus: document.activeElement?.className, textareaValue: document.querySelector(".xterm-helper-textarea")?.value, palette: document.querySelector(".quick-input-widget input")?.value, accessibility: [...document.querySelectorAll(".xterm-accessibility-tree")].map((node) => node.textContent), terminals: [...document.querySelectorAll(".terminal")].map((node) => node.textContent?.slice(0, 14000)), notifications: [...document.querySelectorAll(".notification-list-item")].map((node) => node.textContent) })'), chat: await chat.evaluate('({ feed: document.querySelector("[role=feed]")?.textContent, text: document.querySelector(".chat-body")?.textContent, errors: [...document.querySelectorAll("[role=alert]")].map((node) => node.textContent) })') };
      console.log(`[commands-cli-smoke] continuation: ${JSON.stringify(state)}`);
      if (artifacts) { writeFileSync(join(artifacts, "commands-cli-continuation.json"), JSON.stringify(state, null, 2)); const screenshot = await workbench.screenshot(); if (screenshot) writeFileSync(join(artifacts, "commands-cli-continuation.png"), Buffer.from(screenshot, "base64")); }
    }
    check(Boolean(continued) && after === selected && corePid(dataDir) === pid, `the packaged CLI resumes ${sessionId} on the same Core and IDE receives its message`);
    const directory = join(dataDir, "exports");
    for (const [format, suffix] of [["markdown", ".md"], ["json", ".json"]]) {
      await enter("/export " + format);
      const exported = await waitFor(async () => {
        const file = readdirSync(directory).find(name => name.startsWith(sessionId + "-") && name.endsWith(suffix));
        if (!file) return null;
        const content = readFileSync(join(directory, file), "utf8");
        if (format === "markdown") return content.startsWith("# ") && content.includes("## You\n\nCLI handoff smoke message");
        const document = JSON.parse(content);
        return document.format === "mermaide-session" && document.session.id === sessionId && document.turns.some(turn => turn.prompt === "CLI handoff smoke message");
      }, 15000);
      check(Boolean(exported), "the packaged CLI writes a readable " + format + " session export");
    }
    for (const type of ["keyDown", "keyUp"]) await keyEvent({ type, key: "d", code: "KeyD", windowsVirtualKeyCode: 68, modifiers: 2 });
    check(corePid(dataDir) === pid, "disconnecting the packaged CLI preserves the IDE Core");
  } finally { chat.close(); }
}
