import * as vscode from "vscode";

/** Read-only setup instructions. Opening this command never reads credentials or starts a bot. */
export function registerMessagingSetup(): vscode.Disposable {
  const content = [
    "# " + vscode.l10n.t("Messaging Surfaces"),
    vscode.l10n.t("Optional Slack, Discord and Telegram bots run on your workspace daemon. Only allowlisted human user IDs in private chats can start supervised work, answer supported attention cards and receive results. Session content is sent to the selected messaging provider. Review edits and unsupported or oversized cards in the IDE."),
    "## " + vscode.l10n.t("Setup"),
    vscode.l10n.t("Run these commands on the machine hosting this workspace daemon. Store your bot token with surfaces secret through hidden terminal input; keep tokens out of files and command arguments. The command stores the value in the existing OS keychain. A locked or unavailable keychain fails visibly."),
    "```sh\nread -r -s BOT_TOKEN\nprintf '%s' \"$BOT_TOKEN\" | mermaide surfaces secret messaging:telegram\nunset BOT_TOKEN\n```",
    vscode.l10n.t("Configure one provider with your own exact user ID. Setting disclose to true explicitly permits sending this surface's session content to that provider. Empty allowlists and group chats are refused."),
    "```sh\nprintf '%s' '{\"kind\":\"telegram\",\"users\":[\"YOUR_NUMERIC_USER_ID\"],\"tokenRef\":\"messaging:telegram\",\"disclose\":true}' | mermaide surfaces configure\nmermaide daemon install\nmermaide daemon start\nmermaide surfaces status\n```",
    "- Telegram: create a bot with BotFather, use its bot token, and send it a private message. Remove any existing webhook before using long polling. https://core.telegram.org/bots/api",
    "- Slack: enable Socket Mode, message.im events and interactivity. Grant im:history and chat:write. Store the bot token and an app-level token (connections:write) under separate messaging: references. Set kind to slack, users to Slack user IDs, and appTokenRef to the app credential reference. https://docs.slack.dev/apis/events-api/using-socket-mode/",
    "- Discord: install a bot and permit private messages. Use kind discord and numeric user IDs. Gateway uses DIRECT_MESSAGES; no privileged Message Content intent or public webhook is needed. https://docs.discord.com/developers/events/gateway",
    "## " + vscode.l10n.t("Private-chat commands"),
    "```text\nnew <prompt>\nsay <follow-up prompt>\nstatus\nstop\nanswer <displayed code> <text>\n```",
    vscode.l10n.t("Use the buttons on a complete attention preview. Codes expire after ten minutes and after adapter restart; request status for a fresh preview. stop ends only the session this private conversation created. Core permissions, trust, review and shared budgets still apply."),
    "## " + vscode.l10n.t("Disable or rotate"),
    "```sh\nmermaide surfaces disable telegram\n```",
    vscode.l10n.t("Disabling closes the connection on the next refresh and prevents new actions immediately. It retains Core history and accepted work. Stop work separately if needed. Reconfigure after changing tokens or allowed users; old session bindings cannot transfer to a different bot. Configuration is private to this machine and workspace. No provider is enabled automatically."),
  ].join("\n\n");
  return vscode.Disposable.from(
    vscode.workspace.registerTextDocumentContentProvider("mermaide-messaging", { provideTextDocumentContent: () => content }),
    vscode.commands.registerCommand("mermaide.messaging.setup", async () => { await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.parse("mermaide-messaging:/setup.md")), { preview: true }); }),
  );
}
