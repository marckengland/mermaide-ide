// From /spec to a checked task in the packaged IDE, with a loopback model and real project commands.
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@mermaide/protocol";
import { requestAttachCredentials } from "../../core/packages/cli/src/attach-broker.ts";
import { readRunFile, runFilePath, workspaceHash } from "../../core/packages/cli/src/runfile.ts";

export const specReviewer = "fixture/spec-review-smoke";

const id = "draft-journey";
const folder = ".mermaide/specs/" + id;
const target = "review/spec-value.txt";
const testCommand = "grep -qx verified " + target;
const listenerScript = "review/loopback-listener.mjs";
const listenerCommand = "node " + listenerScript;
const listenerTask = "Open a loopback listener";
const listenerLog = "PACKAGED_LOOPBACK_CHECK_OUTPUT";
const drafts = {
  requirements: "# Requirements\n### Requirement 1: Retain value\n#### Acceptance Criteria\n1. THE Fixture SHALL retain the verified value.\n2. THE Fixture SHALL retain the value across an editor restart.\n\n### Requirement 2: Local listener\n#### Acceptance Criteria\n1. THE Fixture SHALL open a loopback listener.\n",
  design: "# Design\n## Storage (R1.1, R1.2)\nWrite verified to " + target + " and retain it on disk across editor restarts.\n\n## Listener (R2.1)\nCheck that the fixture can bind a local listener.\n",
  tasks: "# Tasks\n- [ ] 1. Store the verified fixture value\n  - _Requirements: 1.1, 1.2_\n  - Verify R1.1 with `" + testCommand + "`\n- [ ] 2. " + listenerTask + "\n  - _Requirements: 2.1_\n  - Verify R2.1 with `" + listenerCommand + "`\n",
};

// The model only proposes writes. The packaged Core performs each one with its normal tools.
export function specWorkflowModel() {
  const writes = [];
  const reviews = [];
  const reply = body => {
    if (!body.includes(folder) && !body.includes(target)) return;
    const { messages, model } = JSON.parse(body);
    const prompt = messages?.findLast(message => message.role === "user")?.content;
    const text = JSON.stringify(prompt ?? "");
    if (model === specReviewer.split("/")[1] && text.includes("Review only the following captured group") && text.includes(target)) {
      const incomplete = text.includes("+review pending");
      reviews.push(incomplete ? "incomplete" : "passed");
      const content = incomplete ? "Incomplete fixture response." : JSON.stringify({ summary: "Captured fixture inspected.", findings: [] });
      return { delta: { role: "assistant", content }, finish: "stop" };
    }
    if (!text.includes(folder)) return;
    const phase = Object.keys(drafts).find(name => text.includes("Write `" + name + ".md` in the spec folder"));
    if (!phase && text.includes("Task 2 of the spec") && text.includes(listenerTask)) return { delta: { role: "assistant", content: "The listener fixture is ready for verification." }, finish: "stop" };
    if (!phase && !text.includes("Store the verified fixture value")) return;
    if (messages.at(-1).role === "tool") return { delta: { role: "assistant", content: "Saved the fixture." }, finish: "stop" };
    const path = phase ? folder + "/" + phase + ".md" : target;
    const content = phase ? drafts[phase] : writes.includes(target) ? "verified\n" : "verified\nreview pending\n";
    writes.push(path);
    const args = { path, content };
    return { delta: { role: "assistant", tool_calls: [{ index: 0, id: "journey-" + writes.length, type: "function", function: { name: "write", arguments: JSON.stringify(args) } }] }, finish: "tool_calls" };
  };
  return { writes, reviews, reply };
}

export function seedSpecWorkflow(workspace) {
  mkdirSync(join(workspace, "review"), { recursive: true });
  mkdirSync(join(workspace, ".mermaide"), { recursive: true });
  writeFileSync(join(workspace, listenerScript), `import { createServer } from "node:net";
const listener = createServer();
listener.once("error", error => {
  console.error(${JSON.stringify(listenerLog)});
  console.error(String(error));
  process.exitCode = 1;
});
listener.listen(0, "127.0.0.1", () => listener.close());
`);
  if (process.platform === "darwin") symlinkSync("review", join(workspace, "review-alias"), "dir");
  writeFileSync(join(workspace, ".mermaide", "permissions.yaml"), "version: 1\nrules:\n  - { kind: write, pattern: 'review/**', decision: allow }\n  - { kind: shell, pattern: 'test -f review/spec-value.txt', decision: allow }\n  - { kind: shell, pattern: '" + testCommand + "', decision: allow }\n  - { kind: shell, pattern: '" + listenerCommand + "', decision: allow }\n");
}

export async function verifySpecWorkflow({ workbench, workspace, platform, dataDir, model, check, waitFor, runCommand, connectWebview, mouseClick }) {
  const command = title => runCommand(workbench, "Mermaide: " + title);
  const read = file => readFileSync(join(workspace, file), "utf8");
  const state = () => JSON.parse(read(folder + "/spec.json"));
  const requireStep = async (test, label) => {
    const ok = await waitFor(test, 20000);
    check(Boolean(ok), label);
    if (!ok) throw new Error(label + " (writes: " + JSON.stringify(model.writes) + ", reviews: " + JSON.stringify(model.reviews) + ")");
  };
  const click = async (expression, label) => {
    await requireStep(() => workbench.evaluate("Boolean(" + expression + ")"), label);
    if (!await mouseClick(workbench, expression)) throw new Error(label);
  };
  const button = name => `[...document.querySelectorAll(".notification-list-item .monaco-button")].find(n => n.textContent.trim() === ${JSON.stringify(name)} && n.offsetParent)`;
  const row = label => `[...document.querySelectorAll(".monaco-list-row")].find(n => n.getAttribute("aria-label")?.startsWith(${JSON.stringify(label)}) && n.offsetParent)`;

  // Wait for the tree to finish scrolling before clicking. Inline actions appear on hover.
  const treePoint = expression => workbench.evaluate(`(() => {
    const node = ${expression};
    if (!node?.offsetWidth) return;
    const rect = node.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    if (node.contains(document.elementFromPoint(x, y))) return { x, y };
    node.scrollIntoView({ block: "nearest" });
  })()`);
  const clickTreeItem = async (item, action) => {
    const center = await treePoint(item);
    if (!center) return false;
    await workbench.call("Input.dispatchMouseEvent", { type: "mouseMoved", ...center });
    const target = await treePoint(item + action);
    if (!target) return false;
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await workbench.call("Input.dispatchMouseEvent", { type, ...target, button: "left", clickCount: type === "mouseMoved" ? 0 : 1 });
    }
    return true;
  };
  const treeClick = (prefix, action, label) => requireStep(() => clickTreeItem(row(prefix), action), label);

  await command("Focus on Chat View");
  const chat = await waitFor(() => connectWebview(workbench.port, "Chat"), 30000);
  if (!chat) throw new Error("No packaged spec chat.");
  try {
    const send = async text => {
      await requireStep(() => chat.evaluate('document.querySelector("textarea.composer-input:enabled")?.value === ""'), "the previous chat command has settled");
      await chat.evaluate(`(() => {
        const input = document.querySelector("textarea.composer-input");
        input.focus();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, ${JSON.stringify(text)});
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await requireStep(() => chat.evaluate(`document.querySelector("textarea.composer-input")?.value === ${JSON.stringify(text)} && Boolean(document.querySelector(".send-button:enabled"))`), "chat accepts " + text.split(" ")[0]);
      await chat.evaluate('document.querySelector(".send-button").click()');
    };
    const before = await chat.evaluate('document.querySelector(".session-tab[aria-selected=true]")?.id ?? null');
    await send("/new ");
    await requireStep(() => chat.evaluate(`(() => { const id = document.querySelector(".session-tab[aria-selected=true]")?.id; return id && id !== ${JSON.stringify(before)}; })()`), "the spec starts in a fresh session");
    await send("/spec " + id + " Retain the verified fixture value.");
    await requireStep(async () => read(folder + "/requirements.md") === drafts.requirements, "/spec drafts requirements through Core");
  } finally { chat.close(); }

  await command("Focus on Specs View");
  await requireStep(async () => {
    if (await workbench.evaluate(`Boolean(${row("requirements.md of spec " + id + ":")})`)) return true;
    await clickTreeItem(row("Spec " + id + ":"), '?.querySelector(".monaco-tl-twistie.collapsible.collapsed")');
    return false;
  }, "the new spec expands to show its documents");
  for (const name of Object.keys(drafts)) {
    const file = name + ".md";
    await treeClick(file + " of spec " + id + ": waiting for approval", "", file + " reaches review");
    await requireStep(() => workbench.evaluate(`[...document.querySelectorAll(".monaco-editor")].some(n => n.getAttribute("data-uri")?.endsWith("/${folder}/${file}") && n.offsetParent)`), file + " opens for review");
    await treeClick(file + " of spec " + id + ": waiting for approval", '?.querySelector("[aria-label*=Approve]")', "Approve " + file);
    const hash = createHash("sha256").update(drafts[name]).digest("hex");
    await requireStep(async () => state().approvals[name]?.sha256 === hash && read(folder + "/" + file) === drafts[name], file + " approval matches the reviewed text");
    if (name === "requirements") await click(button("Draft design.md"), "approval offers a design draft");
    if (name === "design") {
      await click(button("Later"), "design approval can pause before drafting tasks");
      check(model.writes.length === 2 && !existsSync(join(workspace, folder, "tasks.md")), "Later keeps the approval without requesting another write");
      await treeClick("tasks.md of spec " + id + ": to draft", '?.querySelector("[aria-label*=Draft]")', "the Specs tree resumes the pending tasks draft");
    }
  }

  check(model.writes.length === 3 && !existsSync(join(workspace, target)), "approving tasks leaves execution to the user");
  writeFileSync(join(workspace, ".mermaide/project.json"), JSON.stringify({ version: 1, build: "test -f review/spec-value.txt", test: testCommand }) + "\n");
  await command("Review Project Commands");
  await click(button("Confirm"), "the verifier commands are presented for confirmation");
  await requireStep(() => workbench.evaluate('document.querySelector(".part.statusbar")?.textContent.includes("commands confirmed")'), "project commands are confirmed");
  // Enable opt-in review with a second model from the same provider. Run both attempts through the IDE.
  const run = readRunFile(runFilePath(dataDir, workspaceHash(workspace)));
  if (!run) throw new Error("The packaged spec has no owning Core.");
  const attached = await requestAttachCredentials({ dataDir, run });
  const client = createClient({ baseUrl: `http://127.0.0.1:${attached.run.port}`, token: attached.token });
  const core = async (route, request = {}) => {
    const result = await client.call(route, request);
    if (!result.ok) throw new Error(route + ": " + result.error.message);
    return result.value;
  };
  const { roles } = await core("getRoles");
  await core("putRoles", { body: { roles: { ...roles, review: [specReviewer] } } });
  const { revision } = await core("getCodeReviewSettings");
  await core("putCodeReviewSettings", { body: { expectedRevision: revision, onStop: false, specTask: true, mode: "code" } });

  const runTask = async () => {
    await command("Focus on Specs View");
    await treeClick("tasks.md of spec " + id + ": approved", "", "open the approved task list");
    await click(`[...document.querySelectorAll(".codelens-decoration a")].find(n => n.textContent.includes("Run Task") && n.offsetParent)`, "the approved task offers Run Task");
  };
  const receipts = () => state().runs?.["1"] ?? [];
  const assertReview = async (verdict, checkStatus) => {
    const receipt = receipts().at(-1);
    const checks = receipt.attemptResults.at(-1).checks;
    const review = checks.find(check => check.name === "review");
    const reviewId = review?.command.match(/^independent review (rev_[a-f0-9]{32})$/)?.[1];
    if (!reviewId) throw new Error("No independent review record for " + verdict + ": " + (review?.status ?? "missing check"));
    const result = await core("getCodeReview", { params: { id: reviewId } });
    check(result.verdict === verdict && result.files.some(file => file.path === target) && result.reviewers.includes(specReviewer) && !result.authors.includes(specReviewer), `the ${verdict} verdict comes from an independent review of the actual edit`);
    check(review.status === checkStatus && review.exitCode === null, `the receipt records the ${verdict} review without a shell exit code`);
    check(["build", "test"].every(name => checks.some(c => c.name === name && c.status === "passed" && c.exitCode === 0)), `both project commands passed in the ${verdict} review attempt`);
  };
  const findNode = (state, label) => `[...document.querySelectorAll(".spec-map-node.${state}")].find(n=>n.getAttribute("aria-label")?.startsWith(${JSON.stringify("Open " + label)}))`;
  const mapNode = (state, label) => `Boolean(${findNode(state, label)})`;
  const filterTask = async (panel, task = "1") => {
    // The default neighborhood centers on R1.1. The task filter reveals the related criteria.
    await requireStep(() => panel.evaluate(`(() => {
      const input = [...document.querySelectorAll(".spec-map-filters label")].find(label => label.firstChild?.textContent === "Task")?.querySelector("input");
      if (!input) return false;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${JSON.stringify(task)});
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`), "the Spec Map Task filter is available");
    await requireStep(() => panel.evaluate(`(() => {
      const apply = [...document.querySelectorAll(".spec-map-filters vscode-button")].find(button => button.type === "submit");
      if (!apply || apply.disabled) return false;
      apply.click();
      return true;
    })()`), "the Spec Map Task filter is applied");
  };
  const selectCriterion = async (panel, state, label) => {
    await requireStep(() => panel.evaluate(`(() => {
      const node = ${findNode(state, label)};
      if (!node) return false;
      node.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      return true;
    })()`), `select ${label} in Spec Map`);
    await requireStep(() => panel.evaluate(`document.querySelector(".spec-map-selection h2")?.textContent.startsWith(${JSON.stringify(label)})`), `Spec Map shows the details for ${label}`);
  };
  const mappedCheck = shellCommand => `[...document.querySelectorAll(".spec-map-checks li")].find(item => item.querySelector("code")?.textContent === ${JSON.stringify(shellCommand)})`;
  const receiptAction = `[...document.querySelectorAll(".spec-map-selection vscode-button")].find(button => button.textContent.trim() === "Open receipt")`;
  const assertMappedCheck = (panel, label, shellCommand = testCommand, criterion = "R1.1") => requireStep(() => panel.evaluate(`(() => {
    const check = ${mappedCheck(shellCommand)};
    return check?.querySelector("span")?.textContent === ${JSON.stringify(label)} && Boolean(check.querySelector("vscode-button"));
  })()`), `${criterion} shows its mapped test command and ${label.toLowerCase()} evidence with a receipt action`);
  const assertMap = async (mapState, reviewStatus) => {
    await command("Open Spec Map");
    const panel = await waitFor(() => connectWebview(workbench.port, "Mermaide Spec Map"), 30000);
    if (!panel) throw new Error("The packaged Spec Map did not open.");
    try {
      await requireStep(() => panel.evaluate(mapNode(mapState, "1 Store the verified fixture value") + " && " + mapNode(mapState, "1: review (" + reviewStatus + ")")), `Spec Map shows ${mapState} task and review evidence`);
      await filterTask(panel);
      await requireStep(() => panel.evaluate(mapNode(mapState, "R1.1:")), `Spec Map shows the mapped criterion as ${mapState}`);
      await requireStep(() => panel.evaluate(mapNode("unverified", "R1.2:")), "Spec Map keeps the unmapped criterion unverified");
      if (mapState === "verified") {
        await selectCriterion(panel, "unverified", "R1.2:");
        check(await panel.evaluate(`!(${receiptAction})`), "R1.2 has no receipt action");
        await selectCriterion(panel, "verified", "R1.1:");
        await assertMappedCheck(panel, "Verified");
        await panel.evaluate(`(${receiptAction})?.click()`);
      }
    } finally { panel.close(); }
  };

  await runTask();
  await requireStep(async () => receipts().length === 1 && receipts()[0].outcome === "blocked" && read(folder + "/tasks.md").includes("[ ] 1."), "incomplete review blocks the receipt and leaves the task open");
  await assertReview("incomplete", "error");
  await assertMap("failed", "error");

  await runTask();
  await requireStep(async () => receipts().length === 2 && receipts().at(-1).outcome === "passed" && read(folder + "/tasks.md").includes("[x] 1."), "the retry completes with a passing receipt and checks off the task");
  await assertReview("passed", "passed");
  await assertMap("verified", "passed");
  const assertReceiptPreview = async ({ task, receipt, shellCommand, outcome, diagnostic, label }) => {
    const selector = `meta#vscode-markdown-preview-data[data-settings*=${JSON.stringify(receipt.sessionId)}][data-settings*="-map-"]`;
    const preview = await waitFor(() => connectWebview(workbench.port, undefined, { extensionId: "vscode.markdown-language-features", selector }), 30000);
    if (!preview) throw new Error("The native receipt preview did not open for task " + task);
    try {
      const evidenceId = createHash("sha256").update(JSON.stringify([".mermaide/specs", id, task, receipt.sessionId, receipt.startedAt])).digest("hex");
      await requireStep(() => preview.evaluate(`(() => {
        const body = document.querySelector(".markdown-body");
        if (body?.querySelector("h1")?.textContent !== "Spec Map receipt") return false;
        const code = body.querySelector("pre code")?.textContent;
        if (!code) return false;
        const evidence = JSON.parse(code);
        if (evidence.evidenceId !== ${JSON.stringify(evidenceId)} || evidence.command !== ${JSON.stringify(shellCommand)} || evidence.outcome !== ${JSON.stringify(outcome)}) return false;
        if (!${Boolean(diagnostic)}) return true;
        return evidence.diagnostic === ${JSON.stringify(diagnostic)}
          && [...body.querySelectorAll("p")].some(line => line.textContent.trim() === "The sandboxed check reported a denied loopback listener.")
          && !body.textContent.includes(${JSON.stringify(listenerLog)})
          && !/listen (?:EPERM|EACCES)/.test(body.textContent);
      })()`), label);
    } finally { preview.close(); }
  };
  await assertReceiptPreview({ task: "1", receipt: receipts().at(-1), shellCommand: testCommand, outcome: "passed", label: "R1.1 opens the passing receipt for its exact mapped test" });
  check(read(target) === "verified\n", "the retained change passed both real project commands");
  check(JSON.stringify(model.writes) === JSON.stringify([...Object.keys(drafts).map(name => folder + "/" + name + ".md"), target, target]), "each spec document and each implementation attempt was drafted exactly once");
  check(JSON.stringify(model.reviews) === JSON.stringify(["incomplete", "passed"]), "each implementation attempt reached its independent reviewer exactly once");

  // Keep the verified map visible while editing the checked file in another native editor group.
  await command("Open Spec Map");
  const panel = await waitFor(() => connectWebview(workbench.port, "Mermaide Spec Map"), 30000);
  if (!panel) throw new Error("Verified Spec Map is unavailable before the edit.");
  const shortcut = async (key, code, windowsVirtualKeyCode) => {
    for (const type of ["keyDown", "keyUp"]) {
      await workbench.call("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode, modifiers: platform === "darwin" ? 4 : 2 });
    }
  };
  const edited = "saved after verification\n";
  try {
    await filterTask(panel);
    await selectCriterion(panel, "verified", "R1.1:");
    await assertMappedCheck(panel, "Verified");
    await runCommand(workbench, "View: New Editor Group to the Right");
    await shortcut("p", "KeyP", 80);
    await requireStep(() => workbench.evaluate('Boolean(document.activeElement?.closest(".quick-input-widget"))'), "the native file picker opens beside Spec Map");
    await workbench.call("Input.insertText", { text: join(workspace, target) });
    await click(`[...document.querySelectorAll(".quick-input-widget .monaco-list-row")].find(n=>n.getAttribute("aria-label")?.includes("spec-value.txt"))`, "open the verified source in the native editor");
    const editorInput = `[...document.querySelectorAll(".part.editor .monaco-editor")].find(n=>n.offsetParent&&n.getAttribute("data-uri")?.endsWith(${JSON.stringify("/" + target)}))?.querySelector(".native-edit-context,textarea.inputarea")`;
    await requireStep(() => workbench.evaluate(`Boolean(${editorInput})`), "the checked source is editable");
    await workbench.evaluate(`${editorInput}.focus()`);
    await shortcut("a", "KeyA", 65);
    await workbench.call("Input.insertText", { text: edited });
    await shortcut("s", "KeyS", 83);
    await requireStep(async () => read(target) === edited, "a native save changes the checked source after verification");
    await requireStep(() => panel.evaluate(mapNode("stale", "1 Store the verified fixture value") + " && " + mapNode("stale", "1: review (passed)")), "the open Spec Map marks the earlier verification stale after the source save");
    await requireStep(() => panel.evaluate(mapNode("stale", "R1.1:")), "the open Spec Map marks the mapped criterion stale after the source save");
    await assertMappedCheck(panel, "Stale");
    await requireStep(() => panel.evaluate(mapNode("unverified", "R1.2:")), "the unmapped criterion stays unverified after the source save");
    check(receipts().length === 2 && receipts().at(-1).outcome === "passed", "the stale display preserves the original passing receipt");
  } finally { panel.close(); }

  // The macOS package's normal Seatbelt profile refuses the fixture's real listener.
  if (platform === "darwin") {
    const { current } = await core("getProject");
    await core("saveProject", { body: { text: JSON.stringify({ version: 1, test: listenerCommand }) + "\n", baseSha256: current.sha256 } });
    await core("runSpecTask", { params: { id, task: "2" }, body: { model: "fixture/model-1", maxAttempts: 1 } });
    const listenerReceipts = () => state().runs?.["2"] ?? [];
    await requireStep(async () => listenerReceipts().length === 1 && /^- \[ \] 2\./m.test(read(folder + "/tasks.md")), "the listener check leaves its task open and saves the receipt");
    const receipt = listenerReceipts()[0];
    const checkResult = receipt.attemptResults.at(-1)?.checks.find(item => item.name === "test");
    const diagnostic = "loopback_listener_denied";
    check(receipt.outcome === "failed" && receipt.verification === "failed" && checkResult?.sandboxed === true && checkResult.status === "failed" && checkResult.exitCode === 1 && checkResult.command === listenerCommand, "the real sandboxed test exits on a denied listener");
    const listed = await core("listTaskReceipts", { params: { id }, query: { root: ".mermaide/specs", task: "2" } });
    const loadedCheck = listed.receipts.at(-1)?.attemptResults.at(-1)?.checks.find(item => item.name === "test");
    check(checkResult?.diagnostic === undefined && checkResult.output.includes(listenerLog) && /Error: listen (?:EPERM|EACCES): .*127\.0\.0\.1/.test(checkResult.output), "the v1 saved check retains the raw listener error without a new schema field");
    check(loadedCheck?.diagnostic === diagnostic && loadedCheck.output.includes(listenerLog), "Core reloads the structured denial and the raw listener error from the saved receipt");

    await command("Open Spec Map");
    const listenerPanel = await waitFor(() => connectWebview(workbench.port, "Mermaide Spec Map"), 30000);
    if (!listenerPanel) throw new Error("The packaged Spec Map did not open for the listener check.");
    try {
      await filterTask(listenerPanel, "2");
      await selectCriterion(listenerPanel, "failed", "R2.1:");
      await assertMappedCheck(listenerPanel, "Failed", listenerCommand, "R2.1");
      await listenerPanel.evaluate(`(${receiptAction})?.click()`);
    } finally { listenerPanel.close(); }
    await assertReceiptPreview({ task: "2", receipt, shellCommand: listenerCommand, outcome: "failed", diagnostic, label: "R2.1 opens the denial diagnostic without the raw command log" });
  }
}
