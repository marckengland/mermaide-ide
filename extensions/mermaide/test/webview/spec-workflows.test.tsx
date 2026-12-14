// Task 5.6: the Plan and Bug Fix commands against a real Core. "Execute Plan" approves plan.md as
// confirmed and a build session runs it to done; "Reproduce Bug" and "Fix Bug" (approving
// bugfix.md as confirmed) run the Bug Fix to done, with the `mermaide.bugfix` events driving the
// progress line and the notices; "Stop Bug Fix" says when nothing runs; a reproduction that
// doesn't fail raises a `bugfix` card that reaches a chat view and renders with its retry and
// dismiss options, and answering it there resolves it. POSIX shell lines, so skipped on Windows
// (backlog 27.15).
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { BUGFIX_EVENT, SpecStatus, type Attention } from "@mermaide/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { executePlan, fixBug, reproduceBug, stopBugFix, BugfixProgress, type BugfixNotice, type WorkflowCommandPorts } from "../../src/specs/workflows.ts";
import { AttentionTray } from "../../webview/chat/AttentionCards.tsx";
import { openView, startCore, until, type Cleanup, type LiveCore } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const t = (message: string, ...args: (string | number)[]) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));

const PLAN = "# Plan: Trip\n\n## Goal\nWrite the trip file.\n\n## Steps\n1. Write `src/trip.txt`.\n";
const REPRO = 'grep -q 42 src/value.txt || { echo "repro: expected 42, got $(cat src/value.txt)" >&2; exit 1; }\n';
const BUGFIX = "# Bugfix: The value is wrong\n\n## Reproduction\nCommand: `sh tests/repro.sh`\n\n## Root Cause\n`src/value.txt:1` holds 41.\n";
const PERMISSIONS = "version: 1\nrules:\n  - { kind: shell, pattern: 'sh scripts/*', decision: allow }\n  - { kind: shell, pattern: 'sh tests/*', decision: allow }\n  - { kind: write, pattern: 'src/**', decision: allow }\n";
const spec = (workflow: "plan" | "bugfix", extra: Record<string, unknown> = {}) => `${JSON.stringify({ version: 1, workflow, phase: workflow, approvals: { [workflow]: null }, ...extra })}\n`;

function ports(core: LiveCore) {
  const asked: string[] = [];
  const value: WorkflowCommandPorts = {
    call: (route, request) => core.bridge.call(route, request),
    pickSpec: async () => {
      throw new Error("one spec: no picker");
    },
    pickBugfix: async (specs) => specs[0],
    confirm: async (message) => {
      asked.push(message);
      return true;
    },
    describeBug: async () => undefined,
    askBug: async () => undefined,
  };
  return { ports: value, asked };
}

async function bugfixCore(options: { readonly repro: string; readonly maxAttempts?: number }) {
  const core = await startCore(cleanups, {
    replies: [{ pieces: [], toolCalls: [{ id: "call_w", name: "write", args: { path: "src/value.txt", content: "42\n" } }] }, { pieces: ["Fixed."] }],
    files: {
      "scripts/build.sh": 'echo "build ok"\n',
      "scripts/test.sh": 'echo "tests ok"\n',
      "tests/repro.sh": options.repro,
      "src/value.txt": "41\n",
      ".mermaide/permissions.yaml": PERMISSIONS,
      ".mermaide/specs/demo/bugfix.md": BUGFIX,
      ".mermaide/specs/demo/spec.json": spec("bugfix", options.maxAttempts ? { maxAttempts: options.maxAttempts } : {}),
    },
  });
  const confirmed = await core.bridge.call("saveProject", { body: { text: `${JSON.stringify({ version: 1, build: "sh scripts/build.sh", test: "sh scripts/test.sh" })}\n`, baseSha256: null } });
  expect(confirmed.ok).toBe(true);
  const statuses: (string | null)[] = [];
  const notices: BugfixNotice[] = [];
  const progress = new BugfixProgress({ t, onStatus: (text) => statuses.push(text), onNotice: (notice) => notices.push(notice) });
  let finished = 0;
  core.bridge.onEvent((event) => {
    progress.handle(event);
    if (event.type === BUGFIX_EVENT && typeof event.data === "object" && event.data !== null && "reason" in event.data && event.data.reason === "finished") finished += 1;
  });
  return { core, statuses, notices, finished: () => finished };
}

describe.skipIf(process.platform === "win32")("Plan and Bug Fix commands", () => {
  it("Execute Plan approves plan.md as confirmed and a build session runs it to done", async () => {
    const core = await startCore(cleanups, { replies: [{ pieces: ["Done: wrote the trip file."] }], files: { ".mermaide/specs/trip/plan.md": PLAN, ".mermaide/specs/trip/spec.json": spec("plan") } });
    const flow = ports(core);
    const outcome = await executePlan(flow.ports, t);
    expect(outcome).toMatchObject({ kind: "message", level: "info", message: expect.stringMatching(/^Executing the plan of trip in the session ".+"\.$/) });
    expect(flow.asked).toEqual(["Approve plan.md of trip as it is now and execute it in a new build session?"]);
    const status = async () => {
      const read = await core.bridge.call("getSpecStatus", { params: { id: "trip" }, query: {} });
      return read.ok ? SpecStatus.parse(read.value) : null;
    };
    let now = await status();
    for (let i = 0; i < 300 && now?.phase !== "done"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      now = await status();
    }
    expect(now).toMatchObject({ phase: "done", execution: { status: "completed" }, phases: [{ document: "plan", status: "approved" }] });
    // The build turn carried the approved plan.
    expect(JSON.stringify(core.bodies[0])).toContain("Write the trip file.");
    expect(await executePlan(flow.ports, t)).toMatchObject({ kind: "message", level: "info" });
    expect(flow.asked.at(-1)).toBe("Execute the approved plan.md of trip again in a new build session?");
  }, 60_000);

  it("Reproduce Bug, then Fix Bug (approving bugfix.md as confirmed), with progress and notices, to done", async () => {
    const h = await bugfixCore({ repro: REPRO });
    const flow = ports(h.core);
    expect(await reproduceBug(flow.ports, t)).toEqual({ kind: "message", level: "info", message: "Reproducing the bug of demo." });
    await until(() => h.finished() === 1, "the reproduction to finish", 30_000);
    expect(h.statuses).toEqual(["Bug Fix demo: reproducing", "Bug Fix demo: the reproduction fails on the unfixed code", null]);
    expect(h.notices).toEqual([{ level: "info", spec: { id: "demo", root: ".mermaide/specs" }, message: "The bug of demo is reproduced: its reproduction fails on the unfixed code. Review bugfix.md, then run Fix Bug." }]);

    expect(await fixBug(flow.ports, t)).toEqual({ kind: "message", level: "info", message: "Fixing the bug of demo." });
    expect(flow.asked).toEqual(["Approve bugfix.md of demo as it is now (its root cause, and the reproduction sh tests/repro.sh that fails on the unfixed code) and fix the bug?"]);
    await until(() => h.finished() === 2, "the fix to finish", 45_000);
    expect(h.statuses.slice(3)).toEqual(["Bug Fix demo: fixing", "Bug Fix demo: fixing, attempt 1 of 3", "Bug Fix demo: the reproduction and the suite pass", null]);
    expect(h.notices.at(-1)).toMatchObject({ level: "info", message: "The bug of demo is fixed: the reproduction and the suite pass." });
    expect(readFileSync(join(realpathSync.native(h.core.workspace), "src/value.txt"), "utf8")).toBe("42\n");
    // The fix turn was told which files are pinned.
    expect(JSON.stringify(h.core.bodies[0])).toContain("Its files are pinned by SHA-256: `tests/repro.sh`.");
    const read = await h.core.bridge.call("getSpecStatus", { params: { id: "demo" }, query: {} });
    expect(read.ok && SpecStatus.parse(read.value).phase).toBe("done");
    expect(await stopBugFix(flow.ports, t)).toEqual({ kind: "message", level: "info", message: "No Bug Fix run is running." });
  }, 90_000);

  it("a reproduction that doesn't fail raises a bugfix card in chat, rendered with its retry and dismiss options, answered there", async () => {
    const h = await bugfixCore({ repro: 'echo "repro ok"\n', maxAttempts: 1 });
    const view = openView(cleanups, h.core.bridge.relay, h.core.sync);
    await until(() => view.mirror.store.getState().synced, "the view to sync");
    expect(await reproduceBug(ports(h.core).ports, t)).toMatchObject({ kind: "message", level: "info" });
    await until(() => h.finished() === 1, "the reproduction to finish", 30_000);
    expect(h.notices).toEqual([{ level: "warning", spec: { id: "demo", root: ".mermaide/specs" }, message: "The bug of demo wasn't reproduced after 1 attempts. The card in chat says why." }]);
    const cards = (): readonly Attention[] => view.mirror.store.getState().chat.attention;
    await until(() => cards().length === 1, "the card in the chat view");
    const [card] = cards();
    if (!card) throw new Error("no card");
    expect(card).toMatchObject({ kind: "bugfix", detail: { spec: "demo", stage: "reproduce", outcome: "failed", failedChecks: ["reproduction"] }, options: [{ id: "retry" }, { id: "dismiss" }] });
    const html = renderToStaticMarkup(<AttentionTray attention={cards()} sessions={view.mirror.store.getState().chat.sessions} activeSessionId={card.sessionId} onAnswer={async () => null} onOpen={() => undefined} />);
    expect(html).toContain("The bug wasn&#x27;t reproduced");
    expect(html).toContain("No reproduction of demo failed on the unfixed code after 1 attempts.");
    expect(html).toContain("Failed checks: reproduction");
    expect(html).toContain("passed on the unfixed code, so it doesn&#x27;t reproduce the bug");
    expect(html).toContain("<span>Run it again</span>");
    expect(html).toContain("<span>Leave it failed</span>");
    expect(await view.host.chatCall({ type: "chat.answerAttention", attentionId: card.id, answer: { optionId: "dismiss" } })).toMatchObject({ ok: true, value: { status: "answered" } });
    await until(() => cards().length === 0, "the card to leave the chat view");
    expect(h.finished()).toBe(1);
  }, 60_000);
});
