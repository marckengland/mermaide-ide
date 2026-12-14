import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, createWriteStream } from "node:fs";
import { join } from "node:path";
import { ProxyAgent, fetch } from "undici";
import { stopVerificationApp } from "./verify-process.mjs";

const LANGUAGE_PACK = "https://open-vsx.org/api/MS-CEINTL/vscode-language-pack-fr/1.131.0/file/MS-CEINTL.vscode-language-pack-fr-1.131.0.vsix";
const LANGUAGE_PACK_SHA256 = "3abe023cf1e9f7a27052f82eb3dca7afd6f85aa82134c672c3a7f3d1b9a3ab89";
/** A pinned, data-only MIT language pack. Never installed in a developer profile or shipped in the app. */
export async function prepareDisplayLanguage({ cli, directory, user, extensions, environment, proxy, exec, check }) {
  mkdirSync(directory, { recursive: true });
  const vsix = join(directory, "french.vsix"), agent = new ProxyAgent(proxy);
  try {
    let url = LANGUAGE_PACK, bytes;
    for (let hop = 0; hop <= 3; hop++) {
      const address = new URL(url); if (!['open-vsx.org', 'openvsx.eclipsecontent.org'].includes(address.hostname) || address.protocol !== 'https:') throw new Error("Unexpected language-pack download host.");
      const response = await fetch(url, { dispatcher: agent, redirect: "manual", signal: AbortSignal.timeout(60000) });
      if (response.status >= 300 && response.status < 400) { const next = response.headers.get('location'); await response.body?.cancel(); if (!next) throw new Error('Language-pack redirect lacks a destination.'); url = new URL(next, url).href; continue; }
      if (!response.ok) throw new Error('Language-pack download failed.');
      const chunks = []; let size = 0;
      for await (const chunk of response.body) { size += chunk.length; if (size > 20 * 1024 ** 2) throw new Error('Language-pack download exceeds limit.'); chunks.push(chunk); }
      bytes = Buffer.concat(chunks); break;
    }
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== LANGUAGE_PACK_SHA256) throw new Error('Language-pack hash differs from the reviewed input.');
    writeFileSync(vsix, bytes);
    cpSync(new URL('../licenses/VSCode-loc.LICENSE', import.meta.url), join(directory, 'VSCode-loc.LICENSE'));
    const installed = await exec(cli, [`--user-data-dir=${user}`, `--extensions-dir=${extensions}`, '--install-extension', vsix], { timeoutMs: 120000, environment });
    check(installed.status === 0, 'the pinned MIT Open VSX language pack installs in an isolated profile');
    if (installed.status !== 0) throw new Error('Isolated language-pack installation failed: ' + installed.stderr);
    return { user, extensions };
  } finally { await agent.close(); }
}

/** Run after the English app exits. Temporary community strings in the disposable app are restored. */
export async function verifyDisplayLanguage({ input, executable, appRoot, userDataDir, workspace, directory, environment, proxy, platform, check, waitFor, runCommand, connectWorkbench, connectWebview, directConnections, sample, modelCalls }) {
  const extension = join(appRoot, 'extensions', 'mermaide'), bundle = join(extension, 'l10n', 'bundle.l10n.fr.json'), manifestBundle = join(extension, 'package.nls.fr.json');
  const previous = new Map([bundle, manifestBundle].map(file => [file, existsSync(file) ? readFileSync(file) : undefined]));
  let child, connection, chat, timer, sampling = false; const before = modelCalls();
  try {
    if (input.user !== userDataDir) cpSync(join(userDataDir, 'User'), join(input.user, 'User'), { recursive: true });
    writeFileSync(bundle, JSON.stringify({ 'Mermaide Chat': 'Conversation de test', 'Message composer': 'Rédiger un message de test', 'Ask Mermaide. Type # to add context': 'Demandez à Mermaide en français' }));
    writeFileSync(manifestBundle, JSON.stringify({ 'command.chat.openInEditor': 'Ouvrir la conversation de test' }));
    const appLog = createWriteStream(join(directory, 'french-app.log'));
    child = spawn(executable, [`--user-data-dir=${input.user}`, `--extensions-dir=${input.extensions}`, '--locale=fr', '--use-inmemory-secretstorage', '--use-mock-keychain', `--proxy-server=${proxy}`, '--remote-debugging-port=0', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', workspace], { env: environment, stdio: ['ignore', 'pipe', 'pipe'], detached: platform !== 'win32' });
    child.stdout.pipe(appLog, { end: false }); child.stderr.pipe(appLog, { end: false });
    timer = setInterval(async () => { if (sampling || child.exitCode !== null) return; sampling = true; try { sample(await directConnections(child.pid)); } finally { sampling = false; } }, 2000);
    connection = await waitFor(() => connectWorkbench(input.user), 60000); if (!connection) throw new Error('French workbench did not open.');
    const translatedWorkbench = await waitFor(() => connection.evaluate("[...document.querySelectorAll('[aria-label]')].some(node=>node.getAttribute('aria-label').includes('Explorateur'))"), 60000);
    check(Boolean(translatedWorkbench), 'the packaged workbench uses the real Open VSX French language pack');
    await runCommand(connection, 'Mermaide: Ouvrir la conversation de test');
    chat = await waitFor(() => connectWebview(connection.port, 'Conversation de test'), 30000); if (!chat) throw new Error('Localized Mermaide chat did not open.');
    const translated = await waitFor(() => chat.evaluate("document.documentElement.lang==='fr'&&Boolean(document.querySelector('form[aria-label=\"Rédiger un message de test\"]'))&&Boolean(document.querySelector('textarea[placeholder=\"Demandez à Mermaide en français\"]'))"), 15000);
    check(Boolean(translated), 'packaged native command labels and chat bundles follow the same Code-OSS display language');
    check(modelCalls() === before, 'changing display language and opening localized chat make zero model requests');
  } finally {
    clearInterval(timer); chat?.close(); connection?.close(); await stopVerificationApp(child);
    for (const [file, bytes] of previous) if (bytes === undefined) rmSync(file, { force: true }); else writeFileSync(file, bytes);
  }
}
