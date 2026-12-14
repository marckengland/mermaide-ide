import { afterEach, expect, it, vi } from "vitest";
const ui = vi.hoisted(() => ({ commands: new Map<string, () => Promise<void>>(), provider: undefined as undefined | { provideTextDocumentContent: () => string }, shown: vi.fn(), opened: vi.fn(async (uri: unknown) => ({ uri })) }));
vi.mock("vscode", () => ({ l10n: { t: (value: string) => value }, Uri: { parse: (value: string) => value }, commands: { registerCommand: (name: string, run: () => Promise<void>) => { ui.commands.set(name, run); return { dispose: () => ui.commands.delete(name) }; } }, workspace: { registerTextDocumentContentProvider: (_scheme: string, provider: { provideTextDocumentContent: () => string }) => { ui.provider = provider; return { dispose: () => { ui.provider = undefined; } }; }, openTextDocument: ui.opened }, window: { showTextDocument: ui.shown }, Disposable: { from: (...items: { dispose: () => void }[]) => ({ dispose: () => items.forEach(item => item.dispose()) }) } }));
import { registerMessagingSetup } from "../src/messaging.ts";
afterEach(() => { ui.commands.clear(); vi.clearAllMocks(); });
it("opens private-bot setup in a read-only native document without starting work or a provider", async () => {
  const registration = registerMessagingSetup(); await ui.commands.get("mermaide.messaging.setup")!();
  expect(ui.opened).toHaveBeenCalledWith("mermaide-messaging:/setup.md"); expect(ui.shown).toHaveBeenCalledTimes(1);
  const text = ui.provider!.provideTextDocumentContent(); expect(text).toContain("Slack"); expect(text).toContain("Discord"); expect(text).toContain("Telegram"); expect(text).toContain("surfaces configure"); expect(text).toContain("disclose"); expect(text).toContain("allowlisted");
  registration.dispose(); expect(ui.provider).toBeUndefined(); expect(ui.commands.size).toBe(0);
});
