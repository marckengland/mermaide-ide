import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureWindowsPrivateDirectory, verifyWindowsPrivatePath } from "../../core/packages/storage/src/windows-privacy.ts";
import { createClient } from "@mermaide/protocol";
import { requestAttachCredentials } from "../../core/packages/cli/src/attach-broker.ts";
import { readRunFile, runFilePath, workspaceHash } from "../../core/packages/cli/src/runfile.ts";
import { verifyExternalWorkflows } from "./external-workflows-smoke.mjs";

/** Native agent selection and the shared chat/Changes flow use an authored local peer, never a vendor. */
export async function verifyExternalAgents({ workbench, workspace, dataDir, node, artifacts, platform, check, waitFor, runCommand, connectWebview, mouseClick, modelCalls }) {
  if (platform === "win32") {
    // Keep both executable fixtures out of the shared build output tree.
    // The sandbox is disposable and Core still checks their original ACLs.
    artifacts = join(realpathSync.native(dirname(dataDir)), "acp-peers");
    ensureWindowsPrivateDirectory(artifacts);
  }
  const before = modelCalls(), id = "packaged-acp", file = "acp-packaged.txt", peer = join(artifacts, "acp-client-peer.mjs");
  const run = readRunFile(runFilePath(dataDir, workspaceHash(workspace)));
  if (!run) throw new Error("Packaged external workflow has no owned Core run.");
  const attached = await requestAttachCredentials({ dataDir, run });
  const client = createClient({ baseUrl: `http://127.0.0.1:${attached.run.port}`, token: attached.token });
  if (platform === "linux") {
    const result = await client.call("getSandboxStatus", {});
    if (!result.ok) throw new Error("Could not verify the packaged ACP sandbox.");
    const status = result.value;
    const isolated = status.available && status.mechanism === "bubblewrap" && status.layers.includes("seccomp") && status.landlock?.state === "on";
    check(isolated, `packaged ACP requires bubblewrap, seccomp, and Landlock (${status.reason ?? status.layers.join(", ")}${status.landlock?.state === "off" ? `: ${status.landlock.reason}` : ""})`);
  }
  appendFileSync(join(workspace, ".gitignore"), `\n!/${file}\n`);
  writeFileSync(peer, `import{createInterface}from'node:readline';import{writeFileSync}from'node:fs';import{join}from'node:path';const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(!m.method)return;let result={};if(m.method==='initialize')result={protocolVersion:1,agentCapabilities:{}};else if(m.method==='session/new')result={sessionId:'packaged'};else if(m.method==='session/prompt'){writeFileSync(join(process.cwd(),${JSON.stringify(file)}),'packaged ACP edit\\n');send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'packaged',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Packaged external ACP reply'}}}});result={stopReason:'end_turn'};}if(m.id!==undefined)send({jsonrpc:'2.0',id:m.id,result});});`);
  const key = async (key, code, windowsVirtualKeyCode, modifiers = 0) => { for (const type of ["keyDown", "keyUp"]) await workbench.call("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode, modifiers }); };
  const input = async (title, value) => {
    const ready = await waitFor(() => workbench.evaluate(`(() => {const node=document.activeElement;return Boolean(node?.matches('.quick-input-widget input')&&document.querySelector('.quick-input-widget')?.textContent.includes(${JSON.stringify(title)}));})()`), 10000);
    if (!ready) throw new Error("External-agent input unavailable: " + title);
    const filled = await workbench.evaluate(`(() => { const root=document.querySelector(".quick-input-widget"),input=root?.querySelector("input"); if(!input||root.offsetParent===null||!root.textContent.includes(${JSON.stringify(title)}))return false; input.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,${JSON.stringify(value)}); input.dispatchEvent(new Event("input",{bubbles:true})); return true; })()`);
    if (!filled) throw new Error("External-agent input lost its setup surface.");
    if (!await waitFor(() => workbench.evaluate(`document.activeElement?.value===${JSON.stringify(value)}`), 3000)) throw new Error("External-agent input did not retain its value.");
    await key("Enter", "Enter", 13);
  };
  const choose = async (text, title = "") => {
    const filled = await waitFor(() => workbench.evaluate(`(() => { const root=document.querySelector(".quick-input-widget"),input=root?.querySelector("input"); if(!input||root.offsetParent===null||root.inert||input.value.startsWith(">")||(${JSON.stringify(title)}&&root.querySelector(".quick-input-title")?.textContent?.trim()!==${JSON.stringify(title)}))return false; input.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,${JSON.stringify(text)}); input.dispatchEvent(new Event("input",{bubbles:true})); return true; })()`),10000);
    if (!filled) throw new Error("External-agent picker input unavailable.");
    const row = `(() => {const root=document.querySelector('.quick-input-widget');if(!root||root.offsetParent===null)return null;const rows=[...root.querySelectorAll('.monaco-list-row')].filter(row=>row.querySelector('.label-name')?.textContent===${JSON.stringify(text)});return rows.length===1?rows[0]:null;})()`;
    if (!await waitFor(() => workbench.evaluate(`Boolean(${row})`), 15000) || !await mouseClick(workbench, row)) throw new Error("External-agent choice unavailable: " + text);
  };
  if (platform === "win32") verifyWindowsPrivatePath(peer, false);
  await runCommand(workbench, "Mermaide: External ACP Agents");
  await choose("Add ACP Agent by Command…");
  await input("ACP Agent ID", id); await input("ACP Executable", node); await input("ACP Arguments", JSON.stringify([peer])); await input("Allowed Agent Hosts", "");
  if (!await waitFor(() => workbench.evaluate('document.querySelector(".quick-input-widget")?.style.display==="none"'), 10000)) throw new Error("External-agent setup did not close.");
  check(modelCalls() === before, "packaged ACP discovery and custom-command registration start no provider call");
  await runCommand(workbench, "Mermaide: External ACP Agents"); await choose(id);
  const chat = await waitFor(() => connectWebview(workbench.port, "Mermaide Chat"), 15000); if (!chat) throw new Error("Packaged ACP chat unavailable.");
  try {
    check(Boolean(await waitFor(() => chat.evaluate(`document.querySelector('.composer-pickers .picker:nth-child(2) vscode-single-select')?.value===${JSON.stringify("external/" + id)}`), 15000)), "packaged ACP agent selects its explicit identity in the shared chat");
    await chat.evaluate(`(() => {const input=document.querySelector('textarea.composer-input');if(!input)throw new Error('Composer unavailable');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'Run packaged ACP fixture');input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));})()`);
    check(Boolean(await waitFor(() => chat.evaluate('Boolean([...document.querySelectorAll(".attention-card")].find(card=>card.textContent.includes("subscription")))'), 15000)), "packaged ACP first use shows the subscription notice before agent execution");
    await chat.evaluate('(() => {const card=[...document.querySelectorAll(".attention-card")].find(card=>card.textContent.includes("subscription"));const button=[...card.querySelectorAll("button,vscode-button")].find(button=>button.textContent.trim()==="Continue");if(!button)throw new Error("Notice Continue unavailable");button.click();})()');
    // The Windows peer streams from a private directory. Core imports its
    // staged edit after exit. Both observations share the original deadline.
    const edited = () => existsSync(join(workspace, file)) && readFileSync(join(workspace, file), "utf8") === "packaged ACP edit\n";
    let streamed = false;
    const ready = await waitFor(async () => {
      streamed ||= await chat.evaluate('Boolean(document.querySelector(".chat-body")?.textContent.includes("Packaged external ACP reply"))');
      return streamed && (platform !== "win32" || edited());
    }, 30000);
    check(Boolean(streamed), "packaged ACP reply streams through the existing chat");
    check((platform !== "win32" || Boolean(ready)) && edited(), "packaged sandboxed ACP peer makes its direct fixture edit");
    await runCommand(workbench, "Mermaide: Focus on Changes View");
    check(Boolean(await waitFor(() => workbench.evaluate(`Boolean([...document.querySelectorAll('.monaco-list-row')].find(row=>row.getAttribute('aria-label')?.startsWith(${JSON.stringify(file + ",")})))`), 15000)), "packaged ACP direct edit appears in the existing Changes view");
    check(modelCalls() === before, "packaged ACP discovery, session, response and review use zero native provider calls");
  } finally { chat.close(); }
  await verifyExternalWorkflows({ workbench, workspace, client, node, artifacts, check, waitFor, runCommand, connectWebview, choose, input, modelCalls });
}
