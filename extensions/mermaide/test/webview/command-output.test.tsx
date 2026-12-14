import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CommandOutputView } from "../../webview/chat/CommandOutput.tsx";

describe("built-in command output", () => {
  it("shows Core output safely as text and gives its scroll region and close action names", () => {
    const html = renderToStaticMarkup(<CommandOutputView output={{ kind: "output", text: '<script>unexpected()</script>', format: "json" }} onClose={() => {}} />);
    expect(html).toContain('&lt;script&gt;unexpected()&lt;/script&gt;'); expect(html).not.toContain('<script>'); expect(html).toContain('aria-label="Command output"'); expect(html).toContain('Close command result');
  });
  it("renders command Markdown through the existing guarded Markdown view", () => {
    const html = renderToStaticMarkup(<CommandOutputView output={{ kind: "output", text: '**Context**\n\n[Workspace source](src/main.ts#L1)', format: "markdown" }} onClose={() => {}} />);
    expect(html).toContain('<strong>Context</strong>'); expect(html).toContain('src/main.ts#L1');
  });
});
