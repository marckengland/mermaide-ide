import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** All Git writes stay inside verify-build's authored temporary workspace and data root. */
export async function verifyWorktrees({ workbench, workspace, dataDir, check, waitFor, runCommand, mouseClick, modelCalls }) {
  const before = modelCalls();
  const git = (...args) => execFileSync("git", ["-C", workspace, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "Packaged worktree fixture", GIT_AUTHOR_EMAIL: "fixture@mermaide.local", GIT_COMMITTER_NAME: "Packaged worktree fixture", GIT_COMMITTER_EMAIL: "fixture@mermaide.local" } }).trim();
  const file = "worktree-smoke.txt";
  writeFileSync(join(workspace, file), "packaged base\n");
  writeFileSync(join(workspace, ".gitignore"), "*\n!/.gitignore\n!/worktree-smoke.txt\n");
  git("add", "--", file, ".gitignore"); git("commit", "-m", "Isolated packaged worktree base");
  const base = git("rev-parse", "HEAD");
  const hash = createHash("sha256").update(realpathSync.native(workspace)).digest("hex").slice(0, 32);
  const stateFile = join(dataDir, "worktrees", hash, "state.json");
  const state = () => { try { return JSON.parse(readFileSync(stateFile, "utf8")); } catch { return undefined; } };
  const task = () => state()?.records.find(record => record.spec === "packaged" && record.task === "11.1");
  const enter = async () => { for (const type of ["keyDown", "keyUp"]) await workbench.call("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }); };
  const input = async (prompt, value) => {
    const ready = await waitFor(() => workbench.evaluate(`(() => {const input=document.activeElement;return Boolean(input?.matches('.quick-input-widget input')&&document.querySelector('.quick-input-widget')?.textContent.includes(${JSON.stringify(prompt)}));})()`), 10000);
    if (!ready) throw new Error("Task worktree input is unavailable: " + prompt);
    await workbench.call("Input.insertText", { text: value }); await enter();
  };
  const choose = async text => {
    const row = `(() => {const root=document.querySelector('.quick-input-widget');if(!root||root.offsetParent===null)return null;const rows=[...root.querySelectorAll('.monaco-list-row')].filter(row=>row.textContent.includes(${JSON.stringify(text)}));return rows.length===1?rows[0]:null;})()`;
    const ready = await waitFor(() => workbench.evaluate(`Boolean(${row})`), 15000);
    if (!ready || !await mouseClick(workbench, row)) throw new Error("Task worktree choice is unavailable: " + text);
  };
  await runCommand(workbench, "Mermaide: Prepare Task Worktree");
  await input("Spec or task group ID", "packaged"); await input("Task ID", "11.1");
  const prepared = await waitFor(async () => task()?.status === "ready" ? task() : undefined, 30000);
  check(Boolean(prepared?.root && existsSync(prepared.root) && prepared.base === base && prepared.environment.PORT === String(prepared.portBase)), "packaged native preparation creates an owned branch, committed base and assigned port block");
  if (!prepared) throw new Error("Packaged task worktree did not become ready.");
  writeFileSync(join(prepared.root, file), "packaged reviewed change\n");
  await runCommand(workbench, "Mermaide: Mark Task Worktree Ready for Review"); await choose("packaged/11.1");
  check(Boolean(await waitFor(async () => task()?.status === "in_review", 15000)), "packaged native completion releases capacity into review");
  await runCommand(workbench, "Mermaide: Review Task Worktree"); await choose("packaged/11.1");
  const visible = await waitFor(() => workbench.evaluate(`(() => {const tabs=[...document.querySelectorAll('.part.editor .tab.active')];const editors=[...document.querySelectorAll('.monaco-editor .view-lines')];return tabs.some(tab=>tab.textContent.includes(${JSON.stringify(prepared.id)}))&&editors.some(editor=>editor.textContent.replace(/\\u00a0/g,' ').includes('packaged reviewed change'));})()`), 15000);
  check(Boolean(visible) && git("rev-parse", "HEAD") === base && readFileSync(join(workspace, file), "utf8") === "packaged base\n", "packaged native review displays the exact diff without changing the destination");
  if (!visible) {
    const diagnostic = await workbench.evaluate("JSON.stringify({tabs:[...document.querySelectorAll('.part.editor .tab.active')].map(node=>({text:node.textContent,label:node.getAttribute('aria-label')})),editors:[...document.querySelectorAll('.monaco-editor .view-lines')].map(node=>node.textContent.slice(0,5000)),notifications:[...document.querySelectorAll('.notification-list-item')].map(node=>node.textContent)})");
    console.log("[worktrees-smoke] review visibility diagnostic: " + diagnostic);
    throw new Error("Packaged native task review was not visible.");
  }
  await runCommand(workbench, "Mermaide: Merge Task Worktree"); await choose("packaged/11.1"); await choose("Squash commit"); await choose("Remove if safe");
  const confirmed = await waitFor(() => workbench.evaluate("(() => {const buttons=[...document.querySelectorAll('.monaco-dialog-box .monaco-button,.dialog-box .monaco-button')];const button=buttons.find(node=>node.offsetParent!==null&&node.textContent.replace(/&/g,'').trim()==='Merge');if(!button)return false;button.click();return true;})()"), 15000);
  if (!confirmed) {
    const diagnostic = await workbench.evaluate("JSON.stringify({quick:[...document.querySelectorAll('.quick-input-widget')].map(node=>({visible:node.offsetParent!==null,text:node.textContent,input:node.querySelector('input')?.value})),buttons:[...document.querySelectorAll('.monaco-dialog-box .monaco-button,.dialog-box .monaco-button')].map(node=>({text:node.textContent,visible:node.offsetParent!==null})),focus:document.activeElement?.outerHTML.slice(0,1200),notifications:[...document.querySelectorAll('.notification-list-item')].map(node=>node.textContent)})");
    console.log("[worktrees-smoke] confirmation diagnostic: " + diagnostic + " task=" + JSON.stringify(task()) + " destinationChanged=" + String(git("rev-parse", "HEAD") !== base));
    throw new Error("The task merge confirmation was unavailable.");
  }
  const merged = await waitFor(async () => task()?.status === "merged" && !task()?.root, 30000);
  check(Boolean(merged) && readFileSync(join(workspace, file), "utf8") === "packaged reviewed change\n" && !existsSync(prepared.root) && git("rev-list", "--parents", "-n", "1", "HEAD").split(" ").length === 2 && git("status", "--porcelain") === "", "packaged native exact-review squash changes only the isolated destination and safely removes its owned worktree");
  check(modelCalls() === before, "packaged worktree preparation, review, merge and cleanup make zero provider calls");
}
