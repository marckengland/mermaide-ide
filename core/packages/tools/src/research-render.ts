import { mkdtemp, mkdir, writeFile, rm, cp, lstat, readdir } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { chromium, type BrowserContext } from "playwright-core";
import { canonicalPath, CREDENTIAL_STORES } from "@mermaide/policy";
import type { Sandbox } from "@mermaide/sandbox";
import type { ResearchPorts } from "./research.ts";

type RenderInput = Parameters<NonNullable<ResearchPorts["render"]>>[0];
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** Do not expose neighboring Downloads/home files by copying an executable's whole folder. */
export async function copyResearchRuntime(executable: string, destination: string): Promise<void> {
  const name = basename(executable), folder = dirname(executable), binary = await lstat(executable);
  if (!["chrome-headless-shell", "headless_shell"].includes(name) || !binary.isFile() || binary.isSymbolicLink()) throw new Error("Configure a regular Chromium Headless Shell executable.");
  await mkdir(destination, { recursive: true, mode: 0o700 });
  let total = 0;
  const assets = /^(?:chrome-headless-shell|headless_shell|icudtl\.dat|headless_(?:command_resources|lib_data|lib_strings)\.pak|lib(?:EGL|GLESv2|vk_swiftshader|vulkan)\.dylib|v8_context_snapshot(?:\.(?:arm64|x86_64))?\.bin|vk_swiftshader_icd\.json)$/;
  for (const file of await readdir(folder)) {
    if (!assets.test(file)) continue;
    const stat = await lstat(join(folder, file));
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Browser runtime assets must be regular files.");
    total += stat.size; if (total > 768 * 1024 * 1024) throw new Error("Browser runtime exceeds its local copy limit.");
    await cp(join(folder, file), join(destination, file), { dereference: false });
  }
}

/** Fresh local browser, pipe transport, and no browser-owned network sockets. */
export async function renderResearchPage(options: { sandbox: Sandbox; directory: string; home: string; excluded: readonly string[] }, input: RenderInput): Promise<string> {
  input.context.signal.throwIfAborted();
  if (!options.sandbox.status().available || options.sandbox.status().mechanism !== "seatbelt") throw new Error("Local rendering requires an available OS sandbox.");
  await mkdir(options.directory, { recursive: true, mode: 0o700 });
  const scratch = canonicalPath(await mkdtemp(join(options.directory, "render-")));
  const env = { PATH: "/usr/bin:/bin", HOME: scratch, TMPDIR: scratch, LANG: "en_US.UTF-8" };
  // Chromium cannot create a nested Seatbelt sandbox. Its entire disposable process tree
  // is confined by the mandatory outer sandbox instead. Keep the developer's home unreadable.
  if (basename(input.executablePath) !== "chrome-headless-shell" && basename(input.executablePath) !== "headless_shell") { await rm(scratch, { recursive: true, force: true }); throw new Error("Configure a local Chromium Headless Shell executable for sandboxed rendering."); }
  const runtime = join(scratch, "browser-runtime");
  try { await copyResearchRuntime(input.executablePath, runtime); }
  catch { await rm(scratch, { recursive: true, force: true }); throw new Error("The local Headless Shell runtime could not be copied."); }
  let wrapped: Awaited<ReturnType<Sandbox["wrap"]>>;
  try { wrapped = await options.sandbox.wrap({ file: join(runtime, basename(input.executablePath)), args: [], env, cwd: scratch }, {
    browserIPC: true, writable: [{ path: scratch, kind: "temp" }], readOnly: [], network: { kind: "none" },
    denyRead: { home: options.home, patterns: CREDENTIAL_STORES, paths: [options.home, ...options.excluded] },
  }, { label: "webfetch-render", sessionId: input.context.sessionId });
  } catch (error) { await rm(scratch, { recursive: true, force: true }); throw error; }
  let browser: BrowserContext | undefined;
  const owned = new AbortController(), signal = AbortSignal.any([input.context.signal, owned.signal]);
  const pending = new Set<Promise<void>>();
  let navigationRefused = false;
  const close = () => { void browser?.close().catch(() => {}); };
  try {
    if (!wrapped.sandboxed) throw new Error("The OS sandbox did not enforce local rendering.");
    const launcher = join(scratch, "launch-browser");
    const command = [wrapped.command, ...wrapped.args].map(value => value === "-DMERMAIDE_BROWSER_SERVICE=__MERMAIDE_BROWSER_SERVICE__" ? '"-DMERMAIDE_BROWSER_SERVICE=org.chromium.Chromium.MachPortRendezvousServer.$$"' : quote(value)).join(" ");
    await writeFile(launcher, "#!/bin/sh\nexec " + command + ' "$@"\n', { mode: 0o700 });
    input.context.signal.throwIfAborted();
    browser = await chromium.launchPersistentContext(join(scratch, "browser-profile"), {
      executablePath: launcher, env: { ...wrapped.env }, headless: true, chromiumSandbox: false,
      acceptDownloads: false, serviceWorkers: "block", timeout: 15_000,
      args: ["--disable-background-networking", "--disable-extensions", "--disable-sync", "--disable-component-update"],
    });
    signal.addEventListener("abort", close, { once: true }); signal.throwIfAborted();
    let requests = 0, remaining = 8 * 1024 * 1024, root = false;
    const consume = (bytes: number) => {
      signal.throwIfAborted();
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > remaining) { owned.abort(new Error("Research render resource byte budget exceeded.")); signal.throwIfAborted(); }
      remaining -= bytes;
    };
    await browser.routeWebSocket("**/*", socket => socket.close());
    await browser.route("**/*", route => {
      const task = (async () => {
        const request = route.request(), url = request.url();
        if (++requests > 40 || signal.aborted || request.method() !== "GET" || !/^https?:/.test(url)) { await route.abort(); return; }
        try {
          if (!root && url === input.url && request.isNavigationRequest()) { root = true; await route.fulfill({ contentType: "text/html", body: input.html }); return; }
          if (request.isNavigationRequest() && request.frame().parentFrame() === null) { navigationRefused = true; await route.abort(); return; }
          // Browser headers, cookies and request bodies never leave the browser.
          const response = await input.fetch(url, { signal, consume });
          signal.throwIfAborted();
          if (response.url !== url) { await route.fulfill({ status: 302, headers: { location: response.url } }); return; }
          await route.fulfill({ status: 200, contentType: response.contentType, body: Buffer.from(response.bytes) });
        } catch { await route.abort().catch(() => {}); }
      })().catch(() => {});
      pending.add(task); void task.then(() => pending.delete(task)); return task;
    });
    const page = browser.pages()[0] ?? await browser.newPage();
    browser.on("page", popup => { if (popup !== page) void popup.close(); });
    await page.goto(input.url, { waitUntil: "networkidle", timeout: 15_000 });
    await Promise.all(pending); signal.throwIfAborted();
    if (navigationRefused || new URL(page.url()).href.replace(/#.*$/, "") !== new URL(input.url).href.replace(/#.*$/, "")) throw new Error("Rendering attempted another top-level address. Fetch its URL explicitly before using that page.");
    // Computed CSS handles external styles too; the ordinary converter performs the final script/HTML cleanup.
    await page.evaluate(`(() => { for (const element of document.querySelectorAll('body *')) { const s = getComputedStyle(element); if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse' || s.opacity === '0') element.remove(); } })()`);
    return await page.content();
  } catch {
    signal.throwIfAborted();
    if (navigationRefused) throw new Error("Rendering refused another top-level navigation. Fetch its URL explicitly.");
    throw new Error("Local rendering failed or timed out. Check Headless Shell and the page network permissions.");
  } finally {
    signal.removeEventListener("abort", close);
    owned.abort(new Error("Research rendering ended."));
    await browser?.close().catch(() => {});
    await Promise.allSettled(pending);
    await wrapped.release(); await rm(scratch, { recursive: true, force: true });
  }
}
