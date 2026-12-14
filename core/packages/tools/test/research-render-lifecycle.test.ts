import { expect, it, vi } from "vitest";
import type { Sandbox } from "@mermaide/sandbox";
import { context } from "./support.ts";

const state = vi.hoisted(() => ({ route: undefined as undefined | ((route: unknown) => Promise<void>), goto: undefined as undefined | (() => Promise<void>), url: "https://example.test/original", closed: 0, released: 0 }));
vi.mock("node:fs/promises", () => ({ mkdir: async () => {}, mkdtemp: async () => "/tmp/research-fixture", writeFile: async () => {}, rm: async () => {}, cp: async () => {}, readdir: async () => ["chrome-headless-shell"], lstat: async () => ({ isFile: () => true, isSymbolicLink: () => false, size: 1 }) }));
vi.mock("playwright-core", () => ({ chromium: { launchPersistentContext: async () => ({
  pages: () => [{ goto: async () => state.goto?.(), evaluate: async () => {}, content: async () => "<html><body>Rendered content</body></html>", url: () => state.url }],
  routeWebSocket: async () => {}, route: async (_pattern: string, run: (route: unknown) => Promise<void>) => { state.route = run; }, on: () => {}, close: async () => { state.closed++; },
}) } }));
import { renderResearchPage } from "../src/research-render.ts";

const sandbox = {
  status: () => ({ available: true, mechanism: "seatbelt" }),
  wrap: async () => ({ command: "/usr/bin/sandbox-exec", args: ["-DMERMAIDE_BROWSER_SERVICE=__MERMAIDE_BROWSER_SERVICE__"], env: {}, cwd: "/tmp/research-fixture", sandboxed: true, release: async () => { state.released++; } }),
} as unknown as Sandbox;
const route = (url: string, navigation = false) => ({ request: () => ({ url: () => url, method: () => "GET", isNavigationRequest: () => navigation, frame: () => ({ parentFrame: () => null }) }), abort: async () => {}, fulfill: async () => {} });

it("aborts and drains outstanding resource requests before returning a render timeout", async () => {
  const parent = new AbortController(); let resourceSignal: AbortSignal | undefined, settled = false;
  state.goto = async () => { void state.route!(route("https://example.test/slow.js")); await Promise.resolve(); throw new Error("Fixture navigation timed out"); };
  const closed = state.closed, released = state.released;
  try {
    await expect(renderResearchPage({ sandbox, directory: "/tmp", home: "/home/fixture", excluded: [] }, {
      url: "https://example.test/original", html: "<p>Page</p>", executablePath: "/trusted/chrome-headless-shell", context: context(parent.signal),
      fetch: async (_url, options) => new Promise((_resolve, reject) => { resourceSignal = options?.signal ?? parent.signal; resourceSignal.addEventListener("abort", () => { settled = true; reject(new Error("Resource aborted")); }, { once: true }); }),
    })).rejects.toThrow(/timed out/);
    expect(resourceSignal?.aborted).toBe(true); expect(settled).toBe(true); expect(parent.signal.aborted).toBe(false); expect(state.closed).toBe(closed + 1); expect(state.released).toBe(released + 1);
  } finally { parent.abort(); }
});
it("refuses a secondary top-level navigation rather than citing the original page for new content", async () => {
  state.url = "https://example.test/original"; let fetched = 0;
  state.goto = async () => { await state.route!(route("https://example.test/original", true)); await state.route!(route("https://example.test/actual", true)); state.url = "https://example.test/actual"; };
  await expect(renderResearchPage({ sandbox, directory: "/tmp", home: "/home/fixture", excluded: [] }, {
    url: "https://example.test/original", html: "<p>Original</p>", executablePath: "/trusted/chrome-headless-shell", context: context(),
    fetch: async url => { fetched++; return { url, bytes: new TextEncoder().encode("<p>Actual</p>"), contentType: "text/html" }; },
  })).rejects.toThrow(/navigation|top-level|address/i);
  expect(fetched).toBe(0);
});

it("stops remaining resource requests when the shared byte budget is exhausted", async () => {
  const parent = new AbortController(); let fetched = 0;
  state.url = "https://example.test/original";
  state.goto = async () => { await state.route!(route(state.url, true)); for (let index = 0; index < 39; index++) await state.route!(route(`https://example.test/resource-${index}.js`)); };
  await expect(renderResearchPage({ sandbox, directory: "/tmp", home: "/home/fixture", excluded: [] }, {
    url: state.url, html: "<p>Original</p>", executablePath: "/trusted/chrome-headless-shell", context: context(parent.signal),
    fetch: async (url, options) => { fetched++; options.consume(512 * 1024); return { url, bytes: new Uint8Array(512 * 1024), contentType: "application/javascript" }; },
  })).rejects.toThrow(/byte budget/i);
  expect(fetched).toBe(17); expect(parent.signal.aborted).toBe(false);
});
