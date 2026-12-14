// Task 3.3: the session tabs and the attention cards as markup, and the chat model's card ops.
// Keyboard use, focus, the live region, and axe-core run in a real browser in test/a11y/webviews.mjs.
import { applyChatOps, Attention, EMPTY_CHAT, SessionId, type ChatSessionSummary } from "@mermaide/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AttentionTray, attentionText, optionLabel } from "../../webview/chat/AttentionCards.tsx";
import { RECENT_TABS, SessionTabs, tabSessions } from "../../webview/chat/SessionTabs.tsx";

const at = "2026-09-27T10:00:00.000Z";
const sessionId = (n: number) => SessionId.parse(`ses_${String(n).padStart(26, "0")}`);
const summary = (n: number, status: ChatSessionSummary["status"], extra: Partial<ChatSessionSummary> = {}): ChatSessionSummary => ({ id: sessionId(n), title: `Session ${n}`, status, pinned: false, createdAt: at, agent: "build", model: null, effort: null, mode: "autopilot", revert: null, ...extra });
const card = (n: number, session: number, body: Record<string, unknown>): Attention =>
  Attention.parse({ id: `att_${String(n).padStart(32, "0")}`, sessionId: sessionId(session), turnId: null, status: "pending", summary: "s", allowText: false, answer: null, createdAt: at, resolvedAt: null, options: [], ...body });

const question = card(1, 1, { kind: "question", options: [{ id: "o1", label: "SQLite" }, { id: "o2", label: "Postgres", description: "Needs a server" }], allowText: true, detail: { toolCallId: "tc_1", question: "Which database?" } });
const permission = card(2, 2, { kind: "permission", options: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }], detail: { approvalId: `apr_${"a".repeat(32)}`, toolCallId: "tc_2", toolName: "shell", args: { command: "npm test" } } });
const review = card(3, 1, { kind: "review", options: [{ id: "approve", label: "Approve changes" }], detail: { files: ["src/a.ts", "src/b.ts"] } });

describe("session tabs", () => {
  it("give pinned, shown, busy, and waiting sessions a tab, plus the most recent others", () => {
    const sessions = [summary(1, "completed", { pinned: true }), ...Array.from({ length: 10 }, (_, n) => summary(n + 2, "completed")), summary(20, "working"), summary(21, "failed")];
    const tabs = tabSessions(sessions, sessionId(11), [card(9, 21, { kind: "hook", options: [{ id: "allow", label: "Allow" }], detail: { hook: "h", event: "Stop", toolName: null, reason: null } })]);
    expect(tabs.map((session) => session.title)).toEqual(["Session 1", ...Array.from({ length: RECENT_TABS }, (_, n) => `Session ${n + 2}`), "Session 11", "Session 20", "Session 21"]);
  });

  it("render a tab list where each tab says its status and waiting cards in words", () => {
    const html = renderToStaticMarkup(<SessionTabs sessions={[summary(1, "awaiting_review"), summary(2, "working"), summary(3, "failed")]} activeSessionId={sessionId(2)} attention={[review, question]} panelId="chat-panel" onSelect={() => undefined} />);
    expect(html).toContain('role="tablist" aria-label="Sessions"');
    expect(html.match(/role="tab"/g)).toHaveLength(3);
    // One tab stop, on the session shown, which controls the message area.
    expect(html.match(/tabindex="0"/g)).toHaveLength(1);
    expect(html).toContain('aria-selected="true" aria-controls="chat-panel" tabindex="0"');
    expect(html).toContain("Needs review");
    expect(html).toContain("Working");
    expect(html).toContain("Failed");
    expect(html).toContain("2 cards");
  });
});

describe("attention cards", () => {
  it("show every session's cards, the shown session's first, with the agent's options as buttons", () => {
    const html = renderToStaticMarkup(<AttentionTray attention={[permission, question, review]} sessions={[summary(1, "awaiting_user"), summary(2, "awaiting_user", { title: "Deploy" })]} activeSessionId={sessionId(1)} onAnswer={async () => null} onOpen={() => undefined} />);
    expect(html).toContain("Needs your attention (3)");
    const order = ["The agent asks", "Review the changes", "Permission needed"].map((heading) => html.indexOf(heading));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).toContain("Which database?");
    expect(html).toContain("<span>SQLite</span>");
    expect(html).toContain('<span class="option-description">Needs a server</span>');
    expect(html).toContain("Your answer");
    // A card of another session says where it's from and opens it on request.
    expect(html).toContain("In Deploy");
    expect(html).toContain("Open session");
    expect(html).toContain("npm test");
    expect(html).toContain("src/b.ts");
    expect(html).toContain("Rejecting needs checkpoints");
  });

  it("label fixed options with the IDE's own words, and a question's with the agent's", () => {
    expect(optionLabel(permission, "allow")).toBe("Allow");
    expect(optionLabel(review, "approve")).toBe("Approve changes");
    expect(optionLabel(question, "o2")).toBe("Postgres");
    expect(attentionText(permission)).toBe("The agent wants to run shell.");
    expect(attentionText(review)).toBe("The agent changed 2 files.");
  });

  it("show why the policy asks, and the rules 'Always allow' would save, before saving them", () => {
    const asking = card(4, 1, {
      kind: "permission",
      options: ["allow", "deny", "always_workspace", "always_user"].map((id) => ({ id, label: id })),
      detail: { approvalId: `apr_${"b".repeat(32)}`, toolCallId: "tc_4", toolName: "shell", args: { command: "npm install lodash > log.txt" }, reason: 'Needs approval: no rule allows "npm install lodash".', rules: [{ kind: "shell", pattern: "npm install *", decision: "allow" }, { kind: "write", pattern: "log.txt", decision: "allow" }] },
    });
    const html = renderToStaticMarkup(<AttentionTray attention={[asking]} sessions={[summary(1, "awaiting_user")]} activeSessionId={sessionId(1)} onAnswer={async () => null} onOpen={() => undefined} />);
    expect(html).toContain("Needs approval: no rule allows &quot;npm install lodash&quot;.");
    expect(html).toContain("Always allow saves these rules to permissions.yaml:");
    expect(html).toContain(`<ul class="attention-rules" aria-labelledby="attention-rules-${asking.id}">`);
    expect(html).toContain("<code>shell: npm install *</code>");
    expect(html).toContain("<code>write: log.txt</code>");
    expect(html).toContain("<span>Always allow in this workspace</span>");
    expect(html).toContain("<span>Always allow everywhere</span>");
    // Without rules there's nothing to show.
    expect(renderToStaticMarkup(<AttentionTray attention={[permission]} sessions={[]} activeSessionId={null} onAnswer={async () => null} onOpen={() => undefined} />)).not.toContain("attention-rules");
  });
  it("show a failed spec task with its failed checks, why, and the retry option (task 5.5)", () => {
    const task = card(5, 1, {
      kind: "task",
      options: [{ id: "retry", label: "retry" }, { id: "dismiss", label: "dismiss" }],
      detail: { spec: "login", root: ".mermaide/specs", task: "2.1", title: "Lock after five failures", outcome: "failed", attempts: 3, maxAttempts: 3, reason: "test: failed (exit code 1)", failedChecks: ["test"] },
    });
    expect(attentionText(task)).toBe("Task 2.1 (Lock after five failures) failed verification after 3 attempts.");
    expect(optionLabel(task, "retry")).toBe("Run the task again");
    const html = renderToStaticMarkup(<AttentionTray attention={[task]} sessions={[summary(1, "awaiting_user")]} activeSessionId={sessionId(1)} onAnswer={async () => null} onOpen={() => undefined} />);
    expect(html).toContain("A spec task failed");
    expect(html).toContain("Failed checks: test");
    expect(html).toContain("test: failed (exit code 1)");
    expect(html).toContain("<span>Leave it failed</span>");
  });
  it("show a Bug Fix whose fix didn't pass, with why and its retry and dismiss options (task 5.6)", () => {
    const bugfix = card(7, 1, {
      kind: "bugfix",
      options: [{ id: "retry", label: "retry" }, { id: "dismiss", label: "dismiss" }],
      detail: { spec: "demo", root: ".mermaide/specs", stage: "fix", outcome: "failed", attempts: 3, maxAttempts: 3, reason: "The reproduction's files changed: tests/repro.sh; restore them — fix the code, not the test.", failedChecks: ["reproduction"] },
    });
    expect(attentionText(bugfix)).toBe("The fix of demo didn't pass the reproduction and the suite after 3 attempts.");
    expect(optionLabel(bugfix, "retry")).toBe("Run it again");
    const html = renderToStaticMarkup(<AttentionTray attention={[bugfix]} sessions={[summary(1, "awaiting_user")]} activeSessionId={sessionId(1)} onAnswer={async () => null} onOpen={() => undefined} />);
    expect(html).toContain("The bug fix didn&#x27;t pass");
    expect(html).toContain("Failed checks: reproduction");
    expect(html).toContain("restore them — fix the code, not the test.");
    expect(html).toContain("<span>Run it again</span>");
    expect(html).toContain("<span>Leave it failed</span>");
  });
  it("show what a task verifier's permission ask is for (task 5.5)", () => {
    const verifier = card(6, 1, {
      kind: "permission",
      options: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }],
      detail: { approvalId: `apr_${"c".repeat(32)}`, toolCallId: null, toolName: "shell", args: { command: "npm test", cwd: "." }, purpose: "Verifying task 1.1 of demo runs its test check: `npm test`.", reason: 'Needs approval: no rule allows "npm test".' },
    });
    expect(attentionText(verifier)).toBe("The task verifier wants to run shell.");
    const html = renderToStaticMarkup(<AttentionTray attention={[verifier]} sessions={[summary(1, "awaiting_user")]} activeSessionId={sessionId(1)} onAnswer={async () => null} onOpen={() => undefined} />);
    expect(html).toContain('<p class="attention-purpose">Verifying task 1.1 of demo runs its test check: `npm test`.</p>');
    expect(html.indexOf("attention-purpose")).toBeLessThan(html.indexOf("Needs approval"));
    // An agent's ask has no purpose line.
    expect(renderToStaticMarkup(<AttentionTray attention={[permission]} sessions={[]} activeSessionId={null} onAnswer={async () => null} onOpen={() => undefined} />)).not.toContain("attention-purpose");
  });
  it("leave the chat model once answered or cancelled, and a reload replaces them all", () => {
    let state = applyChatOps(EMPTY_CHAT, [{ op: "attention", attention: question }, { op: "attention", attention: permission }]);
    expect(state.attention.map((entry) => entry.id)).toEqual([question.id, permission.id]);
    state = applyChatOps(state, [{ op: "attention", attention: { ...question, status: "answered", answer: { optionId: "o1", text: null }, resolvedAt: at } }]);
    expect(state.attention.map((entry) => entry.id)).toEqual([permission.id]);
    // A resolved card that was never shown changes nothing; a repeat of a pending one replaces it in place.
    state = applyChatOps(state, [{ op: "attention", attention: { ...review, status: "cancelled", resolvedAt: at } }, { op: "attention", attention: permission }]);
    expect(state.attention).toEqual([permission]);
    expect(applyChatOps(state, [{ op: "attentionAll", attention: [review] }]).attention).toEqual([review]);
  });
});
