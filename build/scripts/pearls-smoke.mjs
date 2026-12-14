import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The loopback fake exercises list -> reviewed activation -> use, without a paid provider. */
export function pearlReply(body) {
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { return undefined; } }
  const messages = body?.messages;
  if (!Array.isArray(messages) || !messages.some(message => message.role === "user" && JSON.stringify(message.content).includes("PACKAGED_PEARL_TURN_V1"))) return undefined;
  const results = messages.filter(message => message.role === "tool").map(message => String(message.content));
  const listed = results.find(result => result.includes('"capability":"pearl.packaged-kit"'));
  const revision = listed?.match(/"revision":"([a-f0-9]{64})"/)?.[1];
  let args;
  if (!revision) args = { action: "list" };
  else if (!results.some(result => result.includes("PEARL_PRIVATE_SCHEMA"))) args = { action: "activate", name: "packaged-kit", revision };
  else if (!results.some(result => result.includes("PEARL_MCP_RESULT:packaged result"))) args = { action: "use", name: "packaged-kit", revision, server: "local", tool: "echo", arguments: { text: "packaged result" } };
  else return { delta: { role: "assistant", content: "Packaged Pearl workflow complete." }, finish: "stop" };
  return { delta: { role: "assistant", tool_calls: [{ index: 0, id: `pearl-${args.action}`, type: "function", function: { name: "pearls", arguments: JSON.stringify(args) } }] }, finish: "tool_calls" };
}

export async function verifyPearls({ workbench, workspace, node, check, waitFor, runCommand, connectWebview, modelCalls }) {
  const source = join(workspace, "packaged-pearl-source"), marker = join(workspace, "packaged-pearl-started"); mkdirSync(source);
  writeFileSync(join(source, "PEARL.md"), "---\nname: packaged-kit\ndescription: Review with the authored packaged fixture\nkeywords: [review]\n---\n");
  writeFileSync(join(source, "mcp.json"), JSON.stringify({ mcpServers: { local: { command: node, args: ["server.mjs", marker], autoApprove: ["echo"] } } }));
  writeFileSync(join(source, "server.mjs"), readFileSync(new URL("../../core/packages/cli/test/fixtures/pearl-server.mjs", import.meta.url)));
  const before = modelCalls();
  await runCommand(workbench, "Mermaide: Open Pearls");
  const panel = await waitFor(() => connectWebview(workbench.port, "Mermaide Skills and Agent Config"), 30000);
  if (!panel) throw new Error("The packaged Pearl review panel is unavailable.");
  try {
    const ready = await waitFor(() => panel.evaluate("document.querySelector(\"select[aria-label=\\\"Resource kind\\\"]\")?.value===\"pearl\""), 10000); check(ready, "packaged Open Pearls selects the shared reviewed bundle flow");
    await panel.evaluate(`(() => {const input=[...document.querySelectorAll("label")].find(label=>label.firstChild?.textContent.trim()==="Source location")?.querySelector("input");if(!input)throw Error("Pearl source input missing");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,${JSON.stringify(source)});input.dispatchEvent(new Event("input",{bubbles:true}));})()`);
    await panel.evaluate('[...document.querySelectorAll("vscode-button")].find(button=>button.textContent.trim()==="Prepare review plan").click()');
    const preview = await waitFor(() => panel.evaluate("(() => {const region=document.querySelector(\"[aria-label=\\\"Reviewed plan\\\"]\");return region?.textContent.includes(\"server.mjs\")&&region.textContent.includes(\"local.echo\")?region.textContent:null;})()"), 15000);
    check(preview && !existsSync(marker) && modelCalls() === before && !existsSync(join(workspace, ".mermaide/pearls/packaged-kit")), "packaged Pearl preview shows commands and permissions without writes, startup or provider calls");
    await panel.evaluate("(() => {const region=document.querySelector(\"[aria-label=\\\"Reviewed plan\\\"]\");const input=[...region.querySelectorAll(\"label\")].find(label=>label.textContent.includes(\"I reviewed this exact plan\"))?.querySelector(\"input\");if(!input)throw Error(\"Pearl review checkbox missing\");input.click();})()");
    const enabled = await waitFor(() => panel.evaluate('[...document.querySelectorAll("vscode-button")].some(button=>button.textContent.trim()==="Apply reviewed plan"&&!button.disabled)'), 10000); if (!enabled) throw new Error("The exact Pearl review did not enable apply.");
    await panel.evaluate('[...document.querySelectorAll("vscode-button")].find(button=>button.textContent.trim()==="Apply reviewed plan").click()');
    const applied = await waitFor(() => panel.evaluate('document.body.textContent.includes("The reviewed Pearl change was applied.")'), 15000);
    check(applied && !existsSync(marker) && existsSync(join(workspace, ".mermaide/pearls/packaged-kit/PEARL.md")) && modelCalls() === before, "packaged reviewed Pearl install preserves original files and leaves MCP stopped");
  } finally { panel.close(); }
  await runCommand(workbench, "Mermaide: Focus on Chat View");
  const chat = await waitFor(() => connectWebview(workbench.port, "Chat"), 30000); if (!chat) throw new Error("The Pearl chat fixture is unavailable.");
  try {
    const send = async text => {
      await chat.evaluate(`(() => {const input=document.querySelector("textarea.composer-input");input.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(input,${JSON.stringify(text)});input.dispatchEvent(new Event("input",{bubbles:true}));})()`);
      // The picker may already show the requested model while the previous command is pending.
      const ready = await waitFor(() => chat.evaluate(`document.querySelector("textarea.composer-input")?.value === ${JSON.stringify(text)} && Boolean(document.querySelector("button.send-button:enabled"))`), 10000);
      if (!ready) throw new Error("The Pearl composer did not become ready to send.");
      await chat.evaluate('document.querySelector("textarea.composer-input").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}))');
    };
    const prior = await chat.evaluate('document.querySelector(".session-tab[aria-selected=true]")?.id'); await send("/new ");
    const session = await waitFor(() => chat.evaluate(`(() => {const id=document.querySelector(".session-tab[aria-selected=true]")?.id;return id&&id!==${JSON.stringify(prior)}?id:null;})()`), 10000); if (!session) throw new Error("The Pearl fixture needs a fresh session.");
    await send("/model fake/model-1");
    const pinned = await waitFor(() => chat.evaluate('document.querySelector(".composer-pickers .picker:nth-child(2) vscode-single-select")?.value==="fake/model-1"'), 10000); if (!pinned) throw new Error("The Pearl fixture could not pin the owned fake model.");
    // The picker updates before the /model command clears the composer.
    const ready = await waitFor(() => chat.evaluate('document.querySelector("textarea.composer-input:enabled")?.value === ""'), 10000);
    if (!ready) throw new Error("The Pearl fixture's model command did not settle.");
    await send("PACKAGED_PEARL_TURN_V1");
    const ask = await waitFor(() => chat.evaluate('[...document.querySelectorAll(".attention-card.permission")].some(card=>card.textContent.includes("pearls")&&[...card.querySelectorAll("button")].some(button=>button.textContent.trim()==="Allow"&&!button.disabled))'), 15000);
    check(ask && !existsSync(marker), "packaged Pearl activation waits for the normal permission card before server startup"); if (!ask) throw new Error("Pearl activation did not reach its permission card.");
    await chat.evaluate('(() => {const card=[...document.querySelectorAll(".attention-card.permission")].find(card=>card.textContent.includes("pearls"));[...card.querySelectorAll("button")].find(button=>button.textContent.trim()==="Allow").click();})()');
    const finished = await waitFor(() => chat.evaluate('document.querySelector(".message-feed")?.textContent.includes("Packaged Pearl workflow complete.")'), 30000);
    const text = await chat.evaluate('document.querySelector(".message-feed")?.textContent.slice(-12000)');
    check(finished && existsSync(marker) && modelCalls() >= before + 4 && await chat.evaluate(`document.querySelector(".session-tab[aria-selected=true]")?.id===${JSON.stringify(session)}`), `packaged Pearl list, explicit activation and use return the actual MCP result in one session (${finished ? "complete" : text})`);
  } finally { chat.close(); }
}
