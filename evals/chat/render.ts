import { build } from "esbuild";
import { chromium } from "playwright";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { panelHtml } from "../../extensions/mermaide/src/webviews/html.ts";

interface RenderNode { readonly textContent: string | null; readonly complete: boolean; readonly naturalWidth: number }
interface RenderDocument { querySelector(selector: string): RenderNode | null; querySelectorAll(selector: string): ArrayLike<RenderNode> }

/** Render actual model replies with the production Markdown/Mermaid components and strict CSP. */
export async function replyRenderer(directory: string) {
  const outdir = path.join(directory, "renderer"); mkdirSync(outdir, { mode: 0o700 });
  const source = path.resolve(import.meta.dirname, "../../extensions/mermaide/webview/chat");
  const themes = JSON.parse(readFileSync(path.resolve(source, "../../test/a11y/themes.json"), "utf8"));
  await build({ stdin: { contents: `import React from 'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';import{Markdown}from'./Markdown.tsx';import '../shared/styles.css';import './chat.css';const root=createRoot(document.getElementById('root'));for(const[k,v]of Object.entries(${JSON.stringify({ ...themes.dark, "--vscode-font-family": "system-ui, sans-serif", "--vscode-font-size": "13px", "--vscode-editor-font-family": "monospace", "--vscode-editor-font-size": "13px" })}))document.documentElement.style.setProperty(k,v);window.showReply=(id,text)=>flushSync(()=>root.render(<main><Markdown id={id} text={text} streaming={false}/></main>));window.rendererReady=true;`, resolveDir: source, sourcefile: "reply.tsx", loader: "tsx" }, bundle: true, splitting: true, format: "esm", platform: "browser", jsx: "automatic", outdir, entryNames: "reply", logLevel: "silent", loader: { ".woff": "file", ".woff2": "file", ".ttf": "file" } });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name, value]) => value !== undefined && !/(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(name))) as Record<string, string>;
  const browser = await chromium.launch({ env });
  const page = await browser.newPage({ viewport: { width: 1000, height: 1000 } });
  const problems: string[] = [];
  page.on("pageerror", () => problems.push("Browser runtime error."));
  page.on("console", message => { if (message.type() === "error") problems.push("Browser console or CSP error."); });
  const origin = "https://mermaide-chat-eval.invalid";
  const nonce = "mermaide-local-chat-evaluation";
  const html = panelHtml({ cspSource: origin, scriptUri: `${origin}/reply.js`, styleUri: `${origin}/reply.css`, nonce, title: "Mermaide chat quality check", language: "en", l10n: {}, chunks: true, inlineStyles: true }).replace("<body>", '<body class="vscode-dark">').replace("</head>", '<link rel="stylesheet" href="/fixture.css"></head>');
  const types: Record<string, string> = { ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf" };
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { problems.push("Unexpected browser network request."); return route.abort(); }
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
    if (url.pathname === "/fixture.css") return route.fulfill({ contentType: "text/css", body: "body{background:var(--vscode-editor-background);color:var(--vscode-editor-foreground)}main{max-width:840px;padding:24px;margin:auto}" });
    const file = path.resolve(outdir, `.${url.pathname}`);
    if (!file.startsWith(outdir + path.sep) || !existsSync(file)) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({ contentType: types[path.extname(file)] ?? "application/octet-stream", body: readFileSync(file) });
  });
  try { await page.goto(origin); await page.waitForFunction(() => Boolean((globalThis as unknown as { rendererReady?: boolean }).rendererReady)); }
  catch (error) { await browser.close(); throw error; }
  return {
    async render(id: string, text: string, expectedDiagrams: number) {
      const start = problems.length;
      await page.evaluate(({ id, text }) => (globalThis as unknown as { showReply: (id: string, text: string) => void }).showReply(id, text), { id, text });
      let rendered = true;
      if (expectedDiagrams) rendered = await page.waitForFunction(count => {
        const document = (globalThis as unknown as { document: RenderDocument }).document;
        const images = Array.from(document.querySelectorAll('figure.mermaid img'));
        return images.length === count && images.every(image => image.complete && image.naturalWidth > 0);
      }, expectedDiagrams, { timeout: 20000 }).then(() => true, () => false);
      const view = await page.evaluate(() => {
        const document = (globalThis as unknown as { document: RenderDocument }).document;
        return { text: document.querySelector('.markdown')?.textContent ?? "", tables: document.querySelectorAll('.markdown table').length, diagrams: document.querySelectorAll('figure.mermaid img').length, sources: Array.from(document.querySelectorAll('.code-note')).map(node => node.textContent ?? "") };
      });
      await page.screenshot({ path: path.join(directory, `${id}.png`), fullPage: true });
      return { ...view, rendered, problems: problems.slice(start) };
    },
    close: () => browser.close(),
  };
}
