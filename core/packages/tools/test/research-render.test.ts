import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { Sandbox } from "@mermaide/sandbox";
import { renderResearchPage } from "../src/research-render.ts";
import { context, tempDir, cleanup } from "./support.ts";

it.runIf(process.platform === "darwin")("renders local JavaScript through the OS sandbox without browser-side networking", async () => {
  const sandbox = await Sandbox.detect(), root = tempDir("mermaide-render-");
  const executablePath = chromium.executablePath().replace(/chromium-(\d+)\/chrome-mac-arm64\/.*$/, "chromium_headless_shell-$1/chrome-headless-shell-mac-arm64/chrome-headless-shell"); expect(existsSync(executablePath)).toBe(true);
  const requests: string[] = [];
  try {
    const html = await renderResearchPage({ sandbox, directory: root, home: homedir(), excluded: [] }, {
      url: "https://example.test/article", html: '<html><body><main id="article">Before</main><script>document.querySelector("main").textContent="Rendered useful content";fetch("https://additional.test/private").catch(()=>{});</script></body></html>',
      executablePath, context: context(AbortSignal.timeout(20_000)),
      fetch: async url => { requests.push(url); throw new Error("Additional host is not allowed"); },
    });
    expect(html).toContain("Rendered useful content"); expect(requests).toEqual(["https://additional.test/private"]);
    expect(html).not.toContain("Before</main>");
    expect(existsSync(join(root, "browser-profile"))).toBe(false);
  } finally { cleanup(); }
}, 30_000);

it("refuses to render without an available OS sandbox", async () => {
  const sandbox = await Sandbox.detect({ detect: { platform: "win32", env: {} } });
  await expect(renderResearchPage({ sandbox, directory: "/unused", home: homedir(), excluded: [] }, { url: "https://example.test/", html: "<p>Page</p>", executablePath: "/unused/browser", context: context(), fetch: async () => { throw new Error("No requests expected"); } })).rejects.toThrow(/sandbox/i);
});
