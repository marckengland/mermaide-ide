# Goal UI and background notifications implementation plan

> **For agentic workers:** Use executing-plans, regression-first implementation, and one fresh final review. User authorized continuous execution of accepted tasks; no additional plan handoff, commits, or dependencies.

**Goal:** Finish task 15.2 without adding a second evaluator or exposing session content in OS notifications.

**Architecture:** Reuse SessionGoals and its existing changed callback. Publish redacted runtime goal state through the event bus and a read-only status API. Show state and a Stop action in the current chat. One extension-host notification controller consumes live attention/completion events, checks focus and the user setting, deduplicates replay, and selects the session after a click. A small desktop command bridge uses Code-OSS's existing native toast service.

**Tech Stack:** Existing Node 24, TypeScript, Zod, React, VS Code APIs, and pinned Code-OSS native host. No dependencies.

**Spec:** R2.8, R2.15; design Goal mode and R2.15 notification mapping; tasks 15.2 and completed prerequisite 6.6.

## Constraints and review focus

- Preserve the dirty working tree and stable IDs. Baseline: `/tmp/mermaide-goals-notifications-before`. No repository Git mutations, dependencies, live providers, or DeepSeek spending.
- Keep the existing 30-turn limit, verification, permission/budget stops, and runtime-only restart behavior.
- Notifications contain generic text only. No prompt, title, tool arguments, secret, or model reason enters a native toast.
- Recheck focus and enabled setting at delivery; ignore historical replay and stale or answered attention. A click only navigates and never answers a permission.
- Goal status loading cannot overwrite a newer live event or another session. Reset/restart clears stale runtime status.
- New Core event, command output, UI, and toast payloads have bounded runtime validation.

## 1. Goal state and chat controls

Files: protocol `goals.ts`/index; CLI `session-goals.ts`/serve; webview chat `goal.ts`, `GoalStatus.tsx`, ChatApp/ChatView/CSS; new tests.

- [x] Add regressions for bounded goal state, redacted changed/output data, existing evaluator reuse, status hydration, foreign-session rejection, stale query/event races, and Stop through the existing command path.
- [x] Export `SessionGoal` and `SESSION_GOAL_EVENT`; keep the CLI GoalState type compatible. Add optional redaction to public output/changed state, retaining internal objective and existing controller semantics.
- [x] Wire the existing changed callback to Core events. Add a goal status region with progress/reason and an accessible Stop control using existing chat commands. Use existing theme tokens and four-theme accessibility checks.

## 2. Native background notifications

Files: extension `notifications/{controller,ui}.ts`, activation/config/localization; patch `20-layout-notifications.patch`; new controller/bridge tests and additive packaged smoke coverage.

- [x] Write tests for focus suppression, disabled setting, duplicate/replayed events, multiple sessions, pending attention resolution, completion deduplication, generic payloads, safe click navigation, disposal, and unavailable native support.
- [x] Implement one host controller. Use live validated event IDs and turn transitions, never synthesize completion from an idle session or a goal's intermediate completed turn.
- [x] Add the bounded internal native command using existing `INativeHostService.showToast`; check focus/config again and focus the window after a click. Retain in-editor notification behavior. Default setting enabled; user can disable it.
- [x] Prove the patch applies to the exact pinned source. Verify compiled command registration and notification routing in the packaged app without requiring OS notification-center permission for deterministic tests.

## 3. Verification and continuation

- [x] One fresh final review; fix material findings with regressions.
- [x] Run strict spec evaluation, `npm run check`, and `npm run check:full -- --ide`; record exact evidence and unverified OS/platform paths.
- [x] Update design/task/status/docs. Continue to the next ready task without another go-ahead. Signing/publication and elapsed-time dogfood gates stay open until their real prerequisites exist.

Reusing the pinned host's toast service makes another desktop host require an adapter; it avoids a second notification transport and dependency.
