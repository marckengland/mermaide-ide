/** Escape text for an HTML attribute or element body. */
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
/** Keep JSON inside `<script type="application/json">` from closing the element early. */
const escapeJsonForScript = (json: string) => json.replace(/</g, "\\u003c");

/**
 * The page for a webview panel. The CSP allows only this panel's own module script (by nonce)
 * and the extension's styles and fonts: no inline script, no network, no frames. The l10n
 * bundle is inert JSON. With `chunks`, the bundle may also import its own lazy chunks, which
 * are served from the same folder (`localResourceRoots` holds only the built bundles).
 * `inlineStyles` allows inline styles (never inline script): Mermaid styles the diagrams it
 * draws with <style> elements and style attributes, and measures its labels with them. With no
 * network, frame, or remote image sources, a style can't send anything anywhere.
 */
export function panelHtml(options: { readonly cspSource: string; readonly scriptUri: string; readonly styleUri: string; readonly nonce: string; readonly title: string; readonly language: string; readonly l10n: unknown; readonly chunks?: boolean; readonly inlineStyles?: boolean; readonly surface?: string; readonly initial?: unknown }): string {
  const csp = [
    "default-src 'none'",
    options.chunks ? `script-src 'nonce-${options.nonce}' ${options.cspSource}` : `script-src 'nonce-${options.nonce}'`,
    options.inlineStyles ? `style-src ${options.cspSource} 'unsafe-inline'` : `style-src ${options.cspSource}`,
    `img-src ${options.cspSource} data:`,
    `font-src ${options.cspSource}`,
  ].join("; ");
  return `<!doctype html>
<html lang="${escapeHtml(options.language)}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(options.title)}</title>
<link rel="stylesheet" href="${escapeHtml(options.styleUri)}">
</head>
<body>
<div id="root"${options.surface ? ` data-surface="${escapeHtml(options.surface)}"` : ""}></div>
<script type="application/json" id="mermaide-l10n" nonce="${options.nonce}">${escapeJsonForScript(JSON.stringify(options.l10n ?? {}))}</script>
${options.initial === undefined ? "" : `<script type="application/json" id="mermaide-initial" nonce="${options.nonce}">${escapeJsonForScript(JSON.stringify(options.initial))}</script>`}
<script type="module" nonce="${options.nonce}" src="${escapeHtml(options.scriptUri)}"></script>
</body>
</html>`;
}
