// Additive packaged-app checks for task6.4. The existing review smoke runs first and stays unchanged.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

let requestSequence = 0;
async function panelCoreCall(panel, waitFor, route, request) {
  const id = `editor-smoke-core-${++requestSequence}`;
  await panel.evaluate(`(() => { window.__editorSmokeResult = null; const listen = (event) => { if (event.data?.type === "result" && event.data.id === ${JSON.stringify(id)}) { window.__editorSmokeResult = event.data.result; window.removeEventListener("message", listen); } }; window.addEventListener("message", listen); })()`);
  await panel.postMessage({ type: "core.call", id, route, request });
  return waitFor(() => panel.evaluate("window.__editorSmokeResult"), 10000);
}

/** Explicit fixture consent through the production review API; no scanner or conflict overrides. */
export async function approvePackagedFixture({ workbench, check, waitFor, runCommand, connectWebview }) {
  await runCommand(workbench, "Mermaide: Review Agent Config");
  const panel = await waitFor(() => connectWebview(workbench.port, "Mermaide Skills and Agent Config"), 30000);
  if (!panel) throw new Error("The packaged fixture config review panel is unavailable.");
  try {
    const listed = await panelCoreCall(panel, waitFor, "listSkills", {});
    if (!listed?.ok) throw new Error("The packaged fixture config could not be listed.");
    if (!listed.value.workspaceTrusted) {
      const prepared = await panelCoreCall(panel, waitFor, "prepareSkillUpdate", { body: { operation: "review", reviewId: "workspace-trust" } });
      const plan = prepared?.ok ? prepared.value : undefined;
      if (!plan?.canApply || plan.conflicts.length || plan.findings.some((finding) => finding.severity === "block")) throw new Error("The packaged fixture config requires an explicit blocked-finding or conflict decision.");
      const applied = await panelCoreCall(panel, waitFor, "applySkillUpdate", { params: { id: plan.id }, body: { approvalHash: plan.approvalHash, reviewed: true, resolveConflicts: false, overrideBlocks: false } });
      if (!applied?.ok || applied.value.planId !== plan.id) throw new Error("The packaged fixture config review did not apply the approved plan.");
    }
    const verified = await panelCoreCall(panel, waitFor, "listSkills", {});
    const trusted = verified?.ok && verified.value.workspaceTrusted && verified.value.reviews.every((review) => review.status === "approved" && !review.findings.some((finding) => finding.severity === "block"));
    check(Boolean(trusted), "the packaged fixture explicitly reviews initial workspace config through the production API before tool execution");
    if (!trusted) throw new Error("The packaged fixture config is not trusted after review.");
  } finally { panel.close(); }
  await runCommand(workbench, "Mermaide: Open Chat in Editor");
}

export async function verifyEditorIntegration({ workbench, workspace, platform, check, waitFor, runCommand, connectWebview, mouseClick, artifacts }) {
  await runCommand(workbench, "Mermaide: Open Models and Providers");
  const settings = await waitFor(() => connectWebview(workbench.port, "Mermaide Models and Providers"), 30000);
  if (!settings) { check(false, "the packaged editor smoke can configure its loopback cheap role"); return; }
  try {
    const call = (route, request) => panelCoreCall(settings, waitFor, route, request);
    const current = await call("getRoles", {});
    const applied = current?.ok ? await call("putRoles", { body: { roles: { ...current.value.roles, cheap: ["fake/model-1"] } } }) : undefined;
    check(applied?.ok && applied.value.roles.cheap.length === 1 && applied.value.roles.cheap[0] === "fake/model-1" && applied.value.resolved.cheap === "fake/model-1", "the packaged editor smoke explicitly configures cheap=fake/model-1 through the Core roles API");
    if (!applied?.ok || applied.value.resolved.cheap !== "fake/model-1") return;
  } finally { settings.close(); }
  const file = "review/editor-smoke.ts";
  writeFileSync(join(workspace, file), 'export const editorSmoke: number = "diagnostic fixture";\n');
  const modifiers = platform === "darwin" ? 4 : 2;
  const key = async (key, code, windowsVirtualKeyCode, extra = 0) => {
    for (const type of ["keyDown", "keyUp"]) await workbench.call("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode, modifiers: modifiers | extra });
  };
  const plain = async (key, code, windowsVirtualKeyCode) => { for (const type of ["keyDown", "keyUp"]) await workbench.call("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode }); };
  const capture = async (name) => {
    const state = await workbench.evaluate(`({ focus: document.activeElement?.className, input: document.querySelector(".quick-input-widget input")?.value, rows: [...document.querySelectorAll(".quick-input-widget .monaco-list-row")].slice(0, 5).map((node) => node.getAttribute("aria-label")), tabs: [...document.querySelectorAll(".part.editor .tab.active")].map((node) => node.textContent), scm: [...document.querySelectorAll(".scm-input")].map((node) => ({ text: node.textContent, html: node.innerHTML.slice(0, 6000), inputs: [...node.querySelectorAll("textarea")].map((entry) => entry.value) })), notifications: [...document.querySelectorAll(".notification-list-item")].map((node) => node.textContent) })`);
    console.log(`[editor-smoke] ${name}: ${JSON.stringify(state)}`);
    if (artifacts) { writeFileSync(join(artifacts, `editor-smoke-${name}.json`), JSON.stringify(state, null, 2)); const shot = await workbench.screenshot(); if (shot) writeFileSync(join(artifacts, `editor-smoke-${name}.png`), Buffer.from(shot, "base64")); }
  };
  const captureScm = async (name) => {
    const state = await workbench.evaluate('({ focus: document.activeElement?.outerHTML.slice(0, 1000), palette: [...document.querySelectorAll(".quick-input-widget")].map((node) => ({ text: node.textContent, display: getComputedStyle(node).display, rect: node.getBoundingClientRect().toJSON() })), headers: [...document.querySelectorAll(".pane-header, .composite.title")].map((node) => ({ text: node.textContent, html: node.outerHTML.slice(0, 1800), rect: node.getBoundingClientRect().toJSON() })), inputs: [...document.querySelectorAll(".scm-input")].map((node) => ({ text: node.textContent, html: node.outerHTML.slice(0, 5000), rect: node.getBoundingClientRect().toJSON() })), repositories: [...document.querySelectorAll(".scm-view .monaco-list-row, .scm-provider")].map((node) => ({ text: node.textContent, label: node.getAttribute("aria-label"), html: node.outerHTML.slice(0, 1800), rect: node.getBoundingClientRect().toJSON() })), actions: [...document.querySelectorAll(".action-label")].filter((node) => /Generate Commit Message/.test(node.getAttribute("aria-label") ?? node.getAttribute("title") ?? "")).map((node) => ({ html: node.outerHTML, parent: node.parentElement?.outerHTML.slice(0, 2000), disabled: Boolean(node.closest(".disabled")), rect: node.getBoundingClientRect().toJSON() })), notifications: [...document.querySelectorAll(".notification-list-item")].map((node) => node.textContent) })');
    console.log(`[editor-smoke] ${name}: ${JSON.stringify(state)}`);
    if (artifacts) { writeFileSync(join(artifacts, `editor-smoke-${name}.json`), JSON.stringify(state, null, 2)); const shot = await workbench.screenshot(); if (shot) writeFileSync(join(artifacts, `editor-smoke-${name}.png`), Buffer.from(shot, "base64")); }
  };
  const captureQuickFix = async (name) => {
    const state = await workbench.evaluate('({ focus: document.activeElement?.outerHTML.slice(0, 1600), cursor: document.getElementById("status.editor.selection")?.textContent, groups: [...document.querySelectorAll(".editor-group-container")].map((group) => ({ classes: group.className, tabs: [...group.querySelectorAll(".tab.active")].map((tab) => tab.textContent), editors: [...group.querySelectorAll(".monaco-editor[data-uri]")].map((editor) => ({ uri: editor.getAttribute("data-uri"), rect: editor.getBoundingClientRect().toJSON(), focused: editor.contains(document.activeElement), diagnostics: [...editor.querySelectorAll(".squiggly-error")].map((marker) => ({ html: marker.outerHTML, rect: marker.getBoundingClientRect().toJSON() })) })) })), widgets: [...document.querySelectorAll(".action-widget, .context-view")].map((node) => ({ text: node.textContent?.slice(0, 6000), html: node.outerHTML.slice(0, 8000), rect: node.getBoundingClientRect().toJSON() })), notifications: [...document.querySelectorAll(".notification-list-item")].map((node) => node.textContent) })');
    console.log(`[editor-smoke] ${name}: ${JSON.stringify(state)}`);
    if (artifacts) { writeFileSync(join(artifacts, `editor-smoke-${name}.json`), JSON.stringify(state, null, 2)); const shot = await workbench.screenshot(); if (shot) writeFileSync(join(artifacts, `editor-smoke-${name}.png`), Buffer.from(shot, "base64")); }
  };
  const openFile = async (column = 1) => {
    const query = `${file}:1:${column}`;
    const deadline = Date.now() + 25000; // Existing 10s focus + 15s result-readiness budget.
    const row = `(() => { const root=document.querySelector(".quick-input-widget"); if(!root||root.offsetParent===null||root.inert||root.querySelector("input")?.value!==${JSON.stringify(query)})return null; return [...root.querySelectorAll(".monaco-list-row")].find(node=>(node.getAttribute("aria-label")??"").startsWith("editor-smoke.ts "))??null; })()`;
    let chosen = false;
    while (Date.now() < deadline && !chosen) {
      await workbench.evaluate('document.querySelector(".monaco-workbench .part.editor .tab.active, .monaco-workbench .part.statusbar [tabindex]")?.focus()');
      await key("p", "KeyP", 80);
      const focused = await waitFor(() => workbench.evaluate('Boolean(document.activeElement?.matches(".quick-input-widget input")) && document.querySelector(".quick-input-widget")?.offsetParent!==null'), Math.min(10000, Math.max(1,deadline-Date.now())));
      if (!focused) continue;
      const filled = await workbench.evaluate(`(() => { const root=document.querySelector(".quick-input-widget"),input=root?.querySelector("input"); if(!input||root.offsetParent===null||root.inert||input.value.startsWith(">"))return false; input.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,${JSON.stringify(query)}); input.dispatchEvent(new Event("input",{bubbles:true})); return true; })()`);
      if (!filled) continue;
      const ready = await waitFor(async () => {
        const state = await workbench.evaluate(`({closed:document.querySelector(".quick-input-widget")?.offsetParent===null,ready:Boolean(${row})})`);
        return state?.closed || state?.ready ? state : undefined;
      }, Math.min(15000,Math.max(1,deadline-Date.now())));
      // The preceding async focus command can close Quick Open after it has rendered results.
      // Retry that setup only; hidden retained rows are never accepted as a ready picker.
      if (ready?.ready) chosen = await mouseClick(workbench,row);
    }
    if (!chosen) { await capture("quick-open-not-ready"); return false; }
    const opened = await waitFor(async () => {
      await workbench.evaluate('[...document.querySelectorAll(".part.editor .monaco-editor")].find(node=>node.getAttribute("data-uri")?.includes("/review/editor-smoke.ts"))?.querySelector(".native-edit-context, textarea.inputarea")?.focus()');
      return workbench.evaluate('[...document.querySelectorAll(".part.editor .tab.active")].some(node=>node.textContent.includes("editor-smoke.ts")) && [...document.querySelectorAll(".part.editor .monaco-editor")].some(node=>node.getAttribute("data-uri")?.includes("/review/editor-smoke.ts")&&node.contains(document.activeElement))');
    }, 10000);
    if (!opened) await capture("file-not-opened");
    return opened;
  };
  await runCommand(workbench, "Mermaide: Focus on Chat View");
  const chat = await waitFor(() => connectWebview(workbench.port, "Chat"), 30000);
  check(Boolean(chat), "packaged editor commands can reach the chat sidebar");
  if (!chat) return;
  try {
    const focused = await waitFor(() => chat.evaluate("document.hasFocus()"), 10000);
    if (!focused) throw new Error("The packaged editor fixture's chat-focus command did not finish.");
    const selectedBefore = await chat.evaluate('document.querySelector(".session-tab[aria-selected=true]")?.id ?? null');
    check(Boolean(await openFile()), "packaged editor integration opens a workspace TypeScript fixture");
    await key("a", "KeyA", 65); await key("l", "KeyL", 76);
    const chip = await waitFor(() => chat.evaluate('document.querySelector(".composer-chips")?.textContent?.includes("editor-smoke.ts") || null'), 10000);
    const selectedAfter = await chat.evaluate('document.querySelector(".session-tab[aria-selected=true]")?.id ?? null');
    check(Boolean(chip) && selectedBefore === selectedAfter, "Cmd/Ctrl+L adds the selected file range to the current session");
    await openFile(); await key("a", "KeyA", 65); await key("L", "KeyL", 76, 8);
    const newSession = await waitFor(() => chat.evaluate('Boolean(document.querySelector(".composer-chips")?.textContent?.includes("editor-smoke.ts")) && !document.querySelector(".session-tab[aria-selected=true]") && document.querySelectorAll("[role=feed] article").length === 0'), 10000);
    check(Boolean(newSession), "Cmd/Ctrl+Shift+L starts a new session with the selected code");
    await openFile(); await key("a", "KeyA", 65); await runCommand(workbench, "Mermaide: Explain");
    const prompt = await waitFor(() => chat.evaluate('[...document.querySelectorAll(".message.user")].some((node) => node.textContent.includes("Explain") && node.textContent.includes("editor-smoke.ts")) || null'), 30000);
    check(Boolean(prompt), "the packaged Explain action sends its prompt template and editor reference");
    const sourceLink = await waitFor(() => chat.evaluate('[...document.querySelectorAll(".markdown a")].some((node) => node.textContent === "Open editor smoke") || null'), 30000);
    check(Boolean(sourceLink), "the packaged model reply renders a workspace Markdown source link");
    if (sourceLink) {
      await chat.evaluate('[...document.querySelectorAll(".markdown a")].find((node) => node.textContent === "Open editor smoke")?.click()');
      check(Boolean(await waitFor(() => workbench.evaluate('[...document.querySelectorAll(".part.editor .tab.active")].some((tab) => tab.textContent?.includes("editor-smoke.ts")) || null'), 10000)), "the packaged workspace Markdown link opens its admitted file in the native editor");
    }
    await openFile();
    const diagnostic = '[...document.querySelectorAll(".editor-group-container.active .monaco-editor[data-uri$=\'/review/editor-smoke.ts\'] .squiggly-error")].find(node=>{const rect=node.getBoundingClientRect();return rect.width>0&&rect.height>0;})';
    const diagnosticFocused = `Boolean(${diagnostic}) && [...document.querySelectorAll(".editor-group-container.active .monaco-editor[data-uri$='/review/editor-smoke.ts']")].some(editor=>editor.contains(document.activeElement))`;
    const diagnosticReady = `(${diagnosticFocused}) && Boolean(document.getElementById("status.editor.selection")?.textContent?.includes("Ln 1, Col 20"))`;
    // Quick Open may retain the previous selection even when given a column,
    // and the squiggle is a decoration. Move the real editor cursor to the
    // diagnostic on the first line, checking its visible status after each key.
    const marker = await waitFor(async () => {
      const position = await workbench.evaluate(`(${diagnosticFocused}) ? document.getElementById("status.editor.selection")?.textContent : null`);
      const column = Number(/Ln 1, Col (\d+)/.exec(position ?? "")?.[1]);
      if (!Number.isFinite(column)) return false;
      if (column === 20) return true;
      if (column < 20) await plain("ArrowRight", "ArrowRight", 39);
      else await plain("ArrowLeft", "ArrowLeft", 37);
      return false;
    }, 30000);
    const fixExpression = '[...document.querySelectorAll(".action-widget .action-item, .action-widget .monaco-list-row, .context-view .action-item")].find((node) => { const rect=node.getBoundingClientRect(); return rect.width>0 && rect.height>0 && node.textContent.includes("Ask Mermaide to fix"); })';
    let nextShortcut = 0;
    const quickFix = marker && await waitFor(async () => {
      if (await workbench.evaluate(`Boolean(${fixExpression})`)) return true;
      // Retry only a dismissed or unopened widget while the same diagnostic is
      // still focused. A visible list lacking the provider remains a failure.
      if (Date.now() >= nextShortcut && await workbench.evaluate(`(${diagnosticReady}) && ![...document.querySelectorAll(".action-widget")].some(node=>{const rect=node.getBoundingClientRect();return rect.width>0&&rect.height>0&&getComputedStyle(node).visibility!=="hidden";})`)) {
        nextShortcut = Date.now() + 1200;
        await key(".", "Period", 190);
      }
      return false;
    }, 10000);
    check(Boolean(quickFix), "the packaged TypeScript error offers Ask Mermaide to fix in Quick Fix");
    if (quickFix) {
      await mouseClick(workbench, fixExpression);
      const sent = await waitFor(() => chat.evaluate('document.querySelector(".chat-body")?.textContent?.includes("diagnostic fixture") || document.querySelector(".chat-body")?.textContent?.includes("not assignable") || null'), 30000);
      if (!sent) await captureQuickFix("quick-fix-no-prompt");
      check(Boolean(sent), "the packaged diagnostic quick fix sends the diagnostic and surrounding-code reference");
    } else {
      await captureQuickFix("quick-fix-missing");
      await plain("Escape", "Escape", 27);
    }
    const git = (...args) => spawnSync("git", ["-C", workspace, ...args], { encoding: "utf8" });
    await runCommand(workbench, "Source Control: Focus on Changes View");
    const initRepository = '[...document.querySelectorAll(".welcome-view-content .monaco-button")].find(node=>node.textContent.trim()==="Initialize Repository"&&node.getBoundingClientRect().width>0)';
    const scmReady = await waitFor(() => workbench.evaluate(`(() => {
      if (document.activeElement?.closest?.(".quick-input-widget")) return null;
      return document.querySelector(".scm-input") ? "ready" : ${initRepository} ? "initialize" : null;
    })()`), 10000);
    // Ask Code-OSS to register the repository directly. Detection of a new .git folder can lag.
    if (scmReady === "initialize" && await mouseClick(workbench, initRepository)) {
      await waitFor(() => workbench.evaluate('Boolean(document.querySelector(".scm-input"))'), 10000);
    }
    check(git("init", "-q").status === 0 && git("add", "--", file).status === 0, "the isolated packaged SCM fixture has staged code");
    const buttonExpression = '[...document.querySelectorAll(".action-label")].find((node) => /Generate Commit Message/.test(node.getAttribute("aria-label") ?? node.getAttribute("title") ?? "") && node.getBoundingClientRect().width > 0 && !node.closest(".disabled"))';
    const scmButton = await waitFor(async () => {
      await workbench.evaluate('(() => { const input = [...document.querySelectorAll(".scm-input .native-edit-context, .scm-input textarea.inputarea")].find((node) => { const rect = node.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; }); input?.focus(); })()');
      return workbench.evaluate(`Boolean(${buttonExpression})`);
    }, 30000);
    check(Boolean(scmButton), "Source Control exposes the packaged Generate Commit Message action");
    if (!scmButton) await captureScm("scm-action-missing");
    if (scmButton) {
      console.log(`[editor-smoke] SCM actions before click: ${await workbench.evaluate('JSON.stringify([...document.querySelectorAll(".action-label")].filter((node) => /Generate Commit Message/.test(node.getAttribute("aria-label") ?? node.getAttribute("title") ?? "")).map((node) => { const rect = node.getBoundingClientRect(); return { html: node.outerHTML, parent: node.parentElement?.outerHTML.slice(0, 1200), rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, hit: document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.outerHTML.slice(0, 500) }; }))')}`);
      await mouseClick(workbench, buttonExpression);
      const notices = new Set();
      const filled = await waitFor(async () => {
        const notifications = await workbench.evaluate('[...document.querySelectorAll(".notification-list-item")].map((node) => node.textContent)');
        for (const notice of notifications ?? []) notices.add(notice);
        return workbench.evaluate('document.querySelector(".scm-input .view-lines")?.textContent?.split(String.fromCharCode(160)).join(" ").includes("Edited review/demo.txt.") || [...document.querySelectorAll(".scm-input textarea")].some((node) => node.value.includes("Edited review/demo.txt.")) || null');
      }, 30000);
      if (notices.size) console.log(`[editor-smoke] SCM notifications: ${JSON.stringify([...notices])}`);
      if (!filled) await capture("scm-not-filled");
      check(Boolean(filled) && git("rev-parse", "--verify", "HEAD").status !== 0, "the packaged SCM action fills the commit input and creates no commit");
    }
    await runCommand(workbench, "Mermaide: Focus on Processes View");
    check(Boolean(await waitFor(() => workbench.evaluate('[...document.querySelectorAll(".pane-header")].some((node) => /Processes/.test(node.textContent)) || null'), 10000)), "the packaged Processes view is visible");
    const refresh = await workbench.evaluate('[...document.querySelectorAll(".action-label")].some((node) => /Refresh Processes/.test(node.getAttribute("aria-label") ?? node.getAttribute("title") ?? ""))');
    check(Boolean(refresh), "the packaged Processes view exposes its Refresh control");
  } finally { chat.close(); }
}
