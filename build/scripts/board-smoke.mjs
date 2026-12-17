import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Real packaged panel, Core queue, retained worktree, and native exact review. No provider calls. */
export async function verifyBoard({ workbench, workspace, dataDir, check, waitFor, runCommand, connectWebview, modelCalls }) {
  const before = modelCalls(), folder = join(workspace, ".mermaide", "specs", "board-smoke"); mkdirSync(folder, { recursive: true });
  const documents = { requirements: "# Requirements\n### Requirement 1: Board fixture\n1. THE Fixture SHALL retain independent work.\n", design: "# Design\n## Retained task (R1.1)\nUse an isolated worktree.\n", tasks: "# Tasks\n- [ ] 11.2 Board queue fixture\n  - _Requirements: 1.1_\n" };
  for (const [name, text] of Object.entries(documents)) writeFileSync(join(folder, name + ".md"), text);
  writeFileSync(join(folder, "spec.json"), JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: Object.fromEntries(Object.entries(documents).map(([name, text]) => [name, { at: new Date().toISOString(), sha256: createHash("sha256").update(text).digest("hex") }])) }) + "\n");
  const git = (...args) => execFileSync("git", ["-C", workspace, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Board fixture", GIT_AUTHOR_EMAIL: "fixture@mermaide.local", GIT_COMMITTER_NAME: "Board fixture", GIT_COMMITTER_EMAIL: "fixture@mermaide.local" } });
  git("add", "-f", "--", ...["requirements.md", "design.md", "tasks.md", "spec.json"].map(name => join(folder, name))); git("commit", "-m", "Isolated packaged board inputs");
  const hash = createHash("sha256").update(realpathSync.native(workspace)).digest("hex").slice(0, 32), root = join(dataDir, "worktrees", hash);
  const read = name => { try { return JSON.parse(readFileSync(join(root, name), "utf8")); } catch { return null; } };
  const job = () => read("board.json")?.jobs.find(job => job.spec === "board-smoke");
  const task = () => read("state.json")?.records.find(record => record.id === job()?.worktreeId);
  await runCommand(workbench, "Mermaide: Open Task Board");
  const openPanel = () => connectWebview(workbench.port, "Mermaide Task Board", { selector: "main.board-panel" });
  let panel = await waitFor(openPanel, 30_000);
  check(Boolean(panel), "packaged Task Board command opens its panel"); if (!panel) return;
  try {
    const candidate = await waitFor(() => panel.evaluate("Boolean([...document.querySelectorAll('.board-queue select option')].find(option=>option.value==='.mermaide/specs/board-smoke'))"), 15_000);
    check(Boolean(candidate), "packaged board lists only an approved committed fixture task"); if (!candidate) throw new Error("Packaged board queue candidate is unavailable.");
    await panel.evaluate("(() => { const select=document.querySelector('.board-queue select');select.value='.mermaide/specs/board-smoke';select.dispatchEvent(new Event('change',{bubbles:true})); })()");
    const selected = await waitFor(() => panel.evaluate("Boolean([...document.querySelectorAll('.board-queue label')].find(label=>label.textContent.includes('11.2 Board queue fixture')))"), 10_000);
    if (!selected) throw new Error("Packaged board task selection is unavailable.");
    await panel.evaluate("(() => { const labels=[...document.querySelectorAll('.board-queue label')];labels.find(label=>label.textContent.includes('11.2 Board queue fixture')).querySelector('input').click();labels.find(label=>label.textContent.includes('These tasks are independent')).querySelector('input').click(); })()");
    await panel.evaluate("[...document.querySelectorAll('.board-queue button')].find(button=>button.textContent.trim()==='Queue selected tasks').click()");
    check(Boolean(await waitFor(async () => task()?.status === "ready", 20_000)), "packaged board creates its independent worktree without starting an unreviewed worker");
    const prepared = task(); if (!prepared?.root) throw new Error("Packaged board did not prepare a worktree.");
    check(modelCalls() === before && prepared.root !== realpathSync.native(workspace), "packaged board preserves workspace trust and makes zero provider requests before worker review");
    const stopped = await waitFor(() => panel.evaluate("(() => {const button=document.querySelector('button[aria-label=\"Stop board-smoke / 11.2\"]');if(!button||button.disabled)return false;button.click();return true;})()"), 10_000);
    if (!stopped) throw new Error("Packaged board Stop action is unavailable.");
    check(Boolean(await waitFor(async () => job()?.stage === "cancelled" && task()?.status === "in_review", 15_000)) && existsSync(prepared.root), "packaged board cancellation releases capacity and retains the worktree for review");
    const reviewed = await waitFor(() => panel.evaluate("(() => {const button=document.querySelector('button[aria-label=\"Review board-smoke / 11.2\"]');if(!button||button.disabled)return false;button.click();return true;})()"), 10_000);
    if (!reviewed) throw new Error("Packaged board review action is unavailable.");
    check(Boolean(await waitFor(() => workbench.evaluate(`Boolean([...document.querySelectorAll('.part.editor .tab.active')].find(tab=>tab.textContent.includes(${JSON.stringify(prepared.id)})))`), 15_000)), "packaged board opens the exact owned worktree in the native read-only review");
    panel.close(); await runCommand(workbench, "Mermaide: Open Task Board"); panel = await waitFor(openPanel, 15_000);
    if (!panel) throw new Error("Packaged board could not reopen.");
    check(Boolean(await waitFor(() => panel.evaluate("Boolean([...document.querySelectorAll('.board-card')].find(card=>card.textContent.includes('Stopped by you')&&!card.querySelector('button[aria-label^=\"Merge \"]')))"), 10_000)), "packaged cancelled task stays waiting without a verified merge claim");
    check(modelCalls() === before, "packaged board queue, cancellation, hydration and native review make zero provider requests");
  } finally { panel?.close(); }
}
