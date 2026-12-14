# Goals and session notifications

## Keep working toward a goal

Enter `/goal <objective>` in a session. The existing Core controller runs ordinary turns, checks verification, and asks the configured `cheap` model whether the goal is met. Both a positive judgment and passing verification are required for completion. With `goal_met` on, accepted advice supplies the judgment and the chat shows a verified completion reason. Off and Shadow keep the original evaluator. See [Decisions](decisions.md).

The chat shows the objective, current state, reason, and turn count. Select **Stop goal** or enter `/goal stop` to stop it. `/goal status` reads the current state. A permission request or change review waits for your decision; it cannot be answered by the evaluator.

Goals stop at 30 turns, repeated unresolved gaps, cancellation, or a runtime limit. They belong to the current Core runtime and do not restart automatically after Core exits. Reconnect reads current state through the read-only goal-status API. A delayed response cannot replace a newer event or another session's status.

Each continuation and evaluator call uses model tokens and the shared [budget guard](budgets-and-pairing.md). Configure spending limits in Usage. A turn limit is not a dollar spending limit.

## Control background notifications

When the Mermaide window is not focused, new attention and completion events can show a generic OS notification and an in-editor message. Selecting **Open session** or clicking the OS notification opens the relevant session. It never approves a permission or resumes work by itself.

Notifications contain no session title, objective, prompt, tool arguments, or evaluator reason. Goal turns do not each announce completion; the verified goal result does. Historical events and duplicate delivery are suppressed.

To disable notifications, set this user setting:

```json
"mermaide.notifications.enabled": false
```

The setting applies to the application, so workspace configuration cannot override it. Focus and the setting are checked again before delivery. OS notification permissions and focus modes can suppress native presentation. A regular VS Code host without Mermaide's native command bridge retains the in-editor message.

The packaged desktop uses Code-OSS's existing native toast service. Automated checks cover its bounded command, focus/preference checks, generic payloads, click routing, and goal state. Actual Notification Center presentation, manual screen-reader use, Linux, and Windows require separate verification.
