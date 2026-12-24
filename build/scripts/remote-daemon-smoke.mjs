// Real SSH + packaged remote extension host; disposable keys and workspace only.
// SPDX-License-Identifier: Apache-2.0
import { createServer } from "node:http";
import { spawn, execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { connectCore } from "../../core/packages/cli/src/connect.ts";
import { sshFixture, stop } from "../../core/packages/cli/test/remote/ssh-fixture.ts";
import { stopVerificationApp } from "./verify-process.mjs";
import { verifyRemoteServer } from "./remote-server.mjs";
import { readUpstream } from "./lib.mjs";
const execute = promisify(execFile);

async function fakeRemoteModel() {
  let calls = 0, held;
  const chunk = (delta, finish = null) => "data: " + JSON.stringify({ id: "remote", object: "chat.completion.chunk", created: 1, model: "model", choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n";
  const finish = response => { response.write(chunk({}, "stop")); response.write('data: {"id":"remote","object":"chat.completion.chunk","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":8,"total_tokens":18}}\n\n'); response.end("data: [DONE]\n\n"); };
  const server = createServer((request, response) => { let text = ""; request.on("data", bytes => { text += bytes; }); request.on("end", () => {
    calls++; const body = JSON.parse(text), messages = body.messages ?? [];
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (messages.some(message => message.role === "user" && String(message.content).includes("MERMAIDE_REMOTE_HOLD"))) { held = response; response.write(": accepted remote work\n\n"); return; }
    if (!messages.some(message => message.role === "tool")) {
      response.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "remote-write", type: "function", function: { name: "write", arguments: JSON.stringify({ path: "review/remote-agent.txt", content: "remote agent edit\n" }) } }] }, "tool_calls")); response.end("data: [DONE]\n\n");
    } else { response.write(chunk({ role: "assistant", content: "Remote reviewed edit ready." })); finish(response); }
  }); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { port: server.address().port, calls: () => calls, waiting: () => Boolean(held), release: () => { if (!held) throw Error("Remote fake was not held."); held.write(chunk({ role: "assistant", content: "Remote daemon kept working." })); finish(held); held = undefined; }, close: async () => { held?.destroy(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}

export async function verifyRemoteDaemon({ platform, appRoot, serverRoot, executable, environment, proxy, connectWorkbench, waitFor, check, runCommand, mouseClick, statusExpression, modelCalls, connectWebview }) {
  if (platform !== "darwin" && platform !== "linux") { check(true, "packaged SSH remote workspace remains unverified on this platform (backlog)"); return; }
  const modifier = platform === "darwin" ? 4 : 2;
  verifyRemoteServer(serverRoot, readUpstream().codeOss.commit, JSON.parse(readFileSync(join(appRoot, "product.json"), "utf8")).mermaideRemoteBuild);
  const ssh = await sshFixture(), workspace = join(ssh.root, "remote-project"), dataDir = join(ssh.root, "core-data"), profile = join(ssh.root, "profile"), home = join(ssh.root, "home");
  for (const folder of [workspace, profile, home]) mkdirSync(folder, { recursive: true });
  mkdirSync(join(profile, "User"));
  const linuxSettings = platform === "linux" ? {
    "terminal.integrated.gpuAcceleration": "off",
    "terminal.integrated.defaultProfile.linux": "Fixture Bash",
    "terminal.integrated.profiles.linux": { "Fixture Bash": { path: "/bin/bash", args: [] } },
    ...(proxy ? { "http.proxy": proxy } : {}),
  } : {};
  writeFileSync(join(profile, "User/settings.json"), JSON.stringify({ "workbench.startupEditor": "none", "workbench.tips.enabled": false, "files.autoSave": "off", "window.dialogStyle": "custom", "security.workspace.trust.enabled": false, ...linuxSettings }));
  const file = join(workspace, "remote-proof.txt"), marker = join(workspace, "terminal-proof.txt");
  writeFileSync(file, "remote original\n");
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  execFileSync("git", ["-C", workspace, "init", "-q"], { env: gitEnv, stdio: "ignore" });
  const fake = await fakeRemoteModel(), modelsFile = join(ssh.root, "remote-models.yaml");
  writeFileSync(modelsFile, `version: 1\nproviders:\n  remote: { name: Local remote fixture, sdk: lmstudio, api: "http://127.0.0.1:${fake.port}/v1", env: [] }\nmodels:\n  remote/model: { contextWindow: 100000, price: { input: 0, output: 0 } }\n`);
  mkdirSync(join(workspace, "review")); mkdirSync(join(workspace, ".mermaide"));
  writeFileSync(join(workspace, "review/remote-agent.txt"), "remote agent original\n");
  writeFileSync(join(workspace, ".mermaide/permissions.yaml"), "version: 1\nrules:\n  - { kind: write, pattern: 'review/**', decision: allow }\n");
  execFileSync("git", ["-C", workspace, "add", "remote-proof.txt", "review/remote-agent.txt", ".mermaide/permissions.yaml"], { env: gitEnv, stdio: "ignore" });
  execFileSync("git", ["-C", workspace, "-c", "user.name=Remote fixture", "-c", "user.email=remote-fixture@example.invalid", "commit", "-qm", "Initial isolated fixture"], { env: gitEnv, stdio: "ignore" });
  const before = modelCalls(), env = { ...environment, HOME: home, USERPROFILE: home, MERMAIDE_CORE_DATA_DIR: dataDir, MERMAIDE_CONFIG_DIR: join(home, ".mermaide"), MERMAIDE_DOGFOOD: "0", MERMAIDE_MODELS_FILE: modelsFile, MERMAIDE_DEFAULT_MODEL: "remote/model" };
  // SSH shells and editor hosts use the fixture HOME. The systemd unit is
  // registered in the disposable Linux account's real home.
  const node = join(serverRoot, "core/node"), entry = join(serverRoot, "core/mermaide.mjs");
  const serviceEnv = { ...env, HOME: homedir(), XDG_CONFIG_HOME: join(homedir(), ".config"), MERMAIDE_SHELL: "/bin/bash", MERMAIDE_SHELL_ARGS: "[]" };
  const service = async action => JSON.parse((await execute(node, [entry, "daemon", action, "--workspace", workspace, "--data-dir", dataDir, "--json"], { env: serviceEnv, timeout: 45000, maxBuffer: 65536 })).stdout);
  let daemon, app, workbench, core, chat;
  const key = async (key, code, windowsVirtualKeyCode, modifiers = 0) => { for (const type of ["keyDown", "keyUp"]) await workbench.call("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode, modifiers }); };
  const input = async (prompt, value) => {
    if (!await waitFor(() => workbench.evaluate(`document.querySelector('.quick-input-widget')?.offsetParent !== null && document.querySelector('.quick-input-widget')?.textContent.includes(${JSON.stringify(prompt)}) && document.activeElement?.matches('.quick-input-widget input')`), 15000)) throw Error("Remote connection input did not become ready: " + prompt);
    await key("a", "KeyA", 65, modifier); if (value) await workbench.call("Input.insertText", { text: value }); else await key("Backspace", "Backspace", 8);
    await key("Enter", "Enter", 13);
  };
  try {
    let started;
    if (platform === "linux") {
      await service("install");
      started = await service("start");
      // Remote machine settings are read on the editor host. Match the fixture
      // service's explicitly configured terminal profile and loopback proxy.
      const machine = join(dataDir, "remote", "server", "data", "Machine");
      mkdirSync(machine, { recursive: true, mode: 0o700 });
      writeFileSync(join(machine, "settings.json"), JSON.stringify(linuxSettings), { mode: 0o600 });
    } else {
      daemon = spawn(node, [entry, "serve", "--service", "--handshake", "--workspace", workspace, "--data-dir", dataDir], { env, stdio: ["pipe", "pipe", "pipe"] }); daemon.stderr.resume(); daemon.stdout.resume();
    }
    core = await waitFor(async () => { try { return await connectCore({ workspace, dataDir, startIfMissing: false }); } catch { return undefined; } }, 30000);
    if (!core) throw Error("Remote fixture daemon did not start.");
    if (started) check(started.running && started.pid === core.run.pid && core.run.owner === "daemon" && !core.owned, "packaged SSH fixture attaches to the server bundle's systemd daemon");
    const call = async (route, request = {}) => { const result = await core.client.call(route, request); if (!result.ok) throw Error(route + ": " + result.error.message); return result.value; };
    const config = await call("prepareSkillUpdate", { body: { operation: "review", reviewId: "workspace-trust" } });
    if (!config.canApply || config.conflicts.length || config.findings.some(finding => finding.severity === "block")) throw Error("Remote fixture trust requires manual findings resolution.");
    await call("applySkillUpdate", { params: { id: config.id }, body: { approvalHash: config.approvalHash, reviewed: true, resolveConflicts: false, overrideBlocks: false } });
    const pid = core.run.pid, created = await core.client.call("createSession", { body: { title: "Remote retained native session", mode: "supervised", model: "remote/model" } }); if (!created.ok) throw Error("Remote fixture session unavailable.");
    let launchError;
    const launch = (extra = []) => {
      const child = spawn(executable, [`--user-data-dir=${profile}`, `--extensions-dir=${join(ssh.root, "extensions")}`, "--use-inmemory-secretstorage", "--use-mock-keychain", ...(proxy ? [`--proxy-server=${proxy}`] : []), "--remote-debugging-port=0", "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", "--new-window", ...extra], { env, stdio: ["ignore", "pipe", "pipe"], detached: true }); child.once("error", error => { launchError = error; }); child.stdout.resume(); child.stderr.resume(); return child;
    };
    app = launch();
    workbench = await waitFor(async () => { if (launchError) throw launchError; return connectWorkbench(profile); }, 45000); if (!workbench) throw Error("Remote connection window unavailable.");
    // This new profile offers setup when Core becomes healthy. Let it settle before opening another picker.
    const later = `[...document.querySelectorAll(".quick-input-widget .monaco-list-row")].find(row => row.offsetParent && row.getAttribute("aria-label")?.startsWith("Later,"))`;
    const welcome = await waitFor(() => workbench.evaluate(`document.querySelector(".quick-input-title")?.textContent.trim() === "Welcome to Mermaide" && Boolean(${later})`), 30000);
    if (!welcome || !await mouseClick(workbench, later)) throw Error("Remote fixture did not dismiss first-run setup.");
    await runCommand(workbench, "Mermaide: Connect to Remote Daemon over SSH…");
    await input("SSH host or configured alias", "fixture");
    await input("Absolute remote workspace path", workspace);
    await input("matching Mermaide remote-server bundle", serverRoot);
    await input("local SSH configuration path", ssh.config);
    await input("remote Core data directory", dataDir);
    const connect = `[...document.querySelectorAll('.monaco-dialog-box button, .monaco-dialog-box [role=button]')].find(node=>node.textContent.replaceAll('&','').trim()==='Connect')`;
    if (!await waitFor(() => workbench.evaluate(`Boolean(${connect}) && document.body.textContent.includes('Connect to remote Mermaide?')`), 15000)) throw Error("Remote connection review was not presented.");
    check(true, "packaged SSH connection requires visible host/workspace/server review before connecting");
    if (!await mouseClick(workbench, connect)) throw Error("Remote connection approval unavailable.");
    workbench.close(); workbench = undefined;
    workbench = await waitFor(async () => { const candidate = await connectWorkbench(profile, { titleIncludes: "remote-project" }); if (!candidate) return undefined; if (!await candidate.evaluate(`Boolean(document.getElementById('status.host')) && document.title.includes('remote-project')`)) { candidate.close(); return undefined; } return candidate; }, 60000);
    if (!workbench) throw Error("Native remote workspace did not open.");
    const attached = await waitFor(() => workbench.evaluate(statusExpression).then(value => value === "Mermaide Core: healthy"), 45000);
    check(Boolean(attached), "packaged remote workspace extension attaches to the running daemon");
    if (!attached) {
      console.log("[remote-smoke] Core status:", await workbench.evaluate(statusExpression));
      const logs = join(dataDir, "remote", "server", "data", "logs");
      if (existsSync(logs)) {
        for (const path of readdirSync(logs, { recursive: true }).filter(name => name.endsWith("Mermaide Core.log"))) {
          const reasons = readFileSync(join(logs, path), "utf8").split("\n").filter(line => /\[supervisor\] (?:Daemon |The workspace daemon)/.test(line));
          for (const reason of reasons) console.log("[remote-smoke]", reason);
        }
      }
    }
    // Open/save through Monaco's remote filesystem, not a local test write.
    const query = file;
    const row = `[...document.querySelectorAll('.quick-input-widget .monaco-list-row')].find(node=>(node.getAttribute('aria-label')??'').includes('remote-proof.txt') && node.getBoundingClientRect().height > 0)`;
    let selected = false;
    for (let attempt = 0; attempt < 3 && !selected; attempt++) {
      await workbench.evaluate("document.getElementById('status.host')?.focus()");
      await key("p", "KeyP", 80, modifier);
      if (!await waitFor(() => workbench.evaluate("document.activeElement?.matches('.quick-input-widget input')"), 10000)) continue;
      await workbench.evaluate(`(() => { const input=document.querySelector('.quick-input-widget input'); input.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(query)});input.dispatchEvent(new Event('input',{bubbles:true})); })()`);
      const ready = await waitFor(() => workbench.evaluate(`({ closed:document.querySelector('.quick-input-widget')?.offsetParent === null, ready:document.querySelector('.quick-input-widget input')?.value===${JSON.stringify(query)} && Boolean(${row}) })`).then(value => value?.closed || value?.ready ? value : undefined), 15000);
      if (ready?.ready) selected = await mouseClick(workbench, row);
    }
    if (!selected) throw Error("Remote file was not found.");
    if (!await waitFor(() => workbench.evaluate("Boolean(document.querySelector('.monaco-editor.focused'))"), 10000)) throw Error("Remote editor did not receive focus.");
    await key("a", "KeyA", 65, modifier); await workbench.call("Input.insertText", { text: "remote edited through native editor\n" }); await key("s", "KeyS", 83, modifier);
    check(Boolean(await waitFor(async () => readFileSync(file, "utf8") === "remote edited through native editor\n", 15000)), "native editor saves through the SSH remote filesystem");
    await runCommand(workbench, "Terminal: Create New Terminal");
    if (!await waitFor(() => workbench.evaluate("Boolean(document.querySelector('.terminal.xterm.focus, .xterm.focus'))"), 15000)) throw Error("Remote terminal unavailable.");
    // Real key events reach xterm's onData; Input.insertText alone does not.
    const command = "printf 'remote terminal' > terminal-proof.txt";
    for (const character of command) await workbench.call("Input.dispatchKeyEvent", { type: "char", text: character });
    await key("Enter", "Enter", 13);
    check(Boolean(await waitFor(async () => existsSync(marker) && readFileSync(marker, "utf8") === "remote terminal", 15000)), "native terminal executes in the remote workspace");
    // CDP can edit an unfocused native window. Code-OSS intentionally defers
    // automatic Git status until focus, so request the normal read-only refresh.
    await runCommand(workbench, "Git: Refresh");
    await runCommand(workbench, "Source Control: Focus on Changes View");
    check(Boolean(await waitFor(() => workbench.evaluate("document.querySelector('.scm-view')?.textContent.includes('remote-proof.txt')"), 15000)), "native Git source control sees the remote workspace changes");
    check(core.run.pid === pid && (await core.client.call("getSession", { params: { id: created.value.id } })).ok, "native remote connection retains the daemon PID and existing session");
    await runCommand(workbench, "Mermaide: Open Chat in Editor");
    chat = await waitFor(() => connectWebview(workbench.port, "Mermaide Chat"), 30000); if (!chat) throw Error("Remote chat editor unavailable.");
    if (!await waitFor(() => chat.evaluate("Boolean(document.querySelector('textarea.composer-input'))"), 15000)) throw Error("Remote chat did not mount.");
    const send = text => chat.evaluate(`(() => { const input=document.querySelector('textarea.composer-input');input.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(text)});input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true})); })()`);
    const prior = await chat.evaluate("document.querySelector('.session-tab[aria-selected=true]')?.id"); await send("/new ");
    check(Boolean(await waitFor(() => chat.evaluate(`document.querySelector('.session-tab[aria-selected=true]')?.id !== ${JSON.stringify(prior)} && Boolean(document.querySelector('.session-tab[aria-selected=true]'))`), 15000)), "native remote chat creates a new session through the shared command control");
    await chat.postMessage({ type: "chat.select", sessionId: created.value.id });
    if (!await waitFor(() => chat.evaluate(`document.querySelector('.session-tab[aria-selected=true]')?.id === 'session-tab-${created.value.id}'`), 15000)) throw Error("Remote session selection did not settle.");
    check(true, "native remote chat selects the existing daemon session");
    await send("MERMAIDE_REMOTE_EDIT: edit the isolated review fixture.");
    check(Boolean(await waitFor(async () => readFileSync(join(workspace, "review/remote-agent.txt"), "utf8") === "remote agent edit\n", 45000)), "native remote chat runs the daemon write tool through current policy and checkpoints");
    if (!await waitFor(() => chat.evaluate("document.querySelector('.chat-body')?.textContent.includes('Remote reviewed edit ready.')"), 30000)) throw Error("Remote edit reply unavailable.");
    await runCommand(workbench, "Mermaide: Focus on Changes View");
    const change = "document.querySelector('.monaco-list-row[aria-label^=\"review/remote-agent.txt, changed\"]')";
    if (!await waitFor(() => workbench.evaluate(`Boolean(${change})`), 20000) || !await mouseClick(workbench, change)) throw Error("Remote review change unavailable.");
    const accept = "[...document.querySelectorAll('.monaco-diff-editor .codelens-decoration a')].find(node=>node.textContent.trim()==='Accept change')";
    if (!await waitFor(() => workbench.evaluate(`Boolean(${accept})`), 20000) || !await mouseClick(workbench, accept)) throw Error("Native remote review action unavailable.");
    check(Boolean(await waitFor(() => workbench.evaluate("Boolean(document.querySelector('.monaco-list-row[aria-label*=reviewed]')) && document.querySelectorAll('.monaco-diff-editor .codelens-decoration a').length===0"), 20000)) && readFileSync(join(workspace, "review/remote-agent.txt"), "utf8") === "remote agent edit\n", "native review accepts the remote checkpoint diff and retains the reviewed bytes");
    await runCommand(workbench, "Mermaide: Open Chat in Editor");
    await send("MERMAIDE_REMOTE_HOLD: keep accepted work active across disconnect.");
    if (!await waitFor(async () => fake.waiting(), 30000)) throw Error("Remote retained job did not start.");
    const turns = await call("listTurns", { params: { id: created.value.id } }), retainedTurn = turns.turns.at(-1); if (!retainedTurn) throw Error("Retained turn missing.");
    const jobId = "turn:" + retainedTurn.id;
    check((await call("listJobs")).jobs.some(job => job.id === jobId && job.status === "running"), "remote native submission has an active durable daemon job before disconnect");
    chat.close(); chat = undefined;
    workbench.close(); workbench = undefined; await stopVerificationApp(app); app = undefined;
    check((await core.client.call("health", {})).ok && core.run.pid === pid, "closing remote IDE windows leaves the daemon and session alive");
    check((await call("listJobs")).jobs.some(job => job.id === jobId && job.status === "running"), "active daemon work survives closing every remote IDE window");
    fake.release();
    check(Boolean(await waitFor(async () => (await call("getTurn", { params: { id: retainedTurn.id } })).state === "completed", 30000)), "accepted remote job finishes while disconnected");
    const connections = join(profile, "User/globalStorage/mermaide.mermaide-remote/connections");
    const saved = readdirSync(connections).find(name => /^[a-f0-9]{32}\.json$/.test(name)); if (!saved) throw Error("Reviewed remote profile was not retained.");
    const uri = "vscode-remote://mermaide-ssh+" + saved.slice(0, -5) + workspace;
    app = launch(["--folder-uri", uri]);
    workbench = await waitFor(() => connectWorkbench(profile, { titleIncludes: "remote-project" }), 45000);
    check(Boolean(workbench && await waitFor(() => workbench.evaluate(statusExpression).then(value => value === "Mermaide Core: healthy"), 45000)), "packaged IDE reopens its approved SSH profile and reconnects to the existing daemon");
    check((await core.client.call("getSession", { params: { id: created.value.id } })).ok && core.run.pid === pid, "SSH reconnect retains the same remote session and daemon PID");
    await runCommand(workbench, "Mermaide: Open Chat in Editor");
    chat = await waitFor(() => connectWebview(workbench.port, "Mermaide Chat"), 30000); if (!chat) throw Error("Reconnected remote chat unavailable.");
    await chat.postMessage({ type: "chat.select", sessionId: created.value.id });
    check(Boolean(await waitFor(() => chat.evaluate("document.querySelector('.chat-body')?.textContent.includes('Remote daemon kept working.')"), 20000)), "reconnected native chat displays the result completed while disconnected");
    chat.close(); chat = undefined;
    workbench?.close(); workbench = undefined; await stopVerificationApp(app); app = undefined;
    check(Boolean(await waitFor(async () => !readdirSync(join(dataDir, "remote")).some(name => name.startsWith("host-")), 15000)), "disconnect removes owned remote editor leases while retaining persistent server state");
    check(fake.calls() === 3, "native remote review and retained work use exactly three local fake calls with no replay");
    check(modelCalls() === before, "remote setup and inspection make zero shared or paid provider calls");
  } catch (error) {
    if (workbench) console.log("[remote-smoke]", JSON.stringify(await workbench.evaluate("({title:document.title,picker:document.querySelector('.quick-input-message')?.textContent,dialogs:[...document.querySelectorAll('.monaco-dialog-box')].map(node=>node.textContent),notifications:[...document.querySelectorAll('.notification-list-item')].map(node=>node.textContent)})")));
    throw error;
  } finally {
    try {
      chat?.close(); workbench?.close(); await stopVerificationApp(app); await core?.close();
      if (platform === "linux") await service("uninstall");
      else if (daemon) await stop(daemon);
    } finally {
      try { await ssh.close(); } finally { await fake.close(); }
    }
  }
}
