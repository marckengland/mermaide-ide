# Agent Focus and session artifacts

> Implement inline with executing-plans. One final fresh Astra review and one root fix pass. Preserve the dirty baseline; no Git publication or dependency changes.

**Goal:** Complete task 11.3, R34.1–R34.4: a reversible full-window layout with session navigation, shared chat, spec/task/change/artifact context, and durable safe artifacts.

**Approach:** Reuse the existing editor chat webview and ChatSync. Keep ChatView mounted when Focus changes, retain hidden webviews, and leave classic editor buffers open. A small patch in group 20 adds the title-bar toggle and native layout capture/restore. Session artifacts use the existing workspace database and retention/backup lifecycle, with immutable content, bounded storage and idempotent creation. No new dependencies.

This makes executable HTML previews and additional binary formats separate work; safe text, Mermaid, code and PNG previews cover this task.

## Review focus

- A toggle, close, reload or failed native command must restore prior sidebar/panel/group layout and preserve editor/chat state.
- Back/forward and context requests must remain bound to the current session and ignore stale responses, deleted sessions and Core resets.
- Artifact creation/replay must enforce session/turn ownership, immutable payloads, resource bounds and current redaction; session cleanup and backups must preserve their intended lifecycle.
- Artifact previews must stay inert under production CSP, including malicious Markdown, Mermaid, titles, code and malformed/oversized images. Native actions carry IDs rather than arbitrary paths or commands.
- Focus shares attention, selections and streaming with classic chat; it must not duplicate model calls, announcements or permission answers.

## 1. Artifact protocol and persistence

- [x] Observe RED for all four kinds, immutable/idempotent saves, restart retrieval, session/turn ownership, bounds and deletion.
- [x] Add strict protocol schemas and additive migration 14. Store session-owned metadata/content in SQLite; validate bounded PNG and redact text before storage. Test the automatic migration backup against the prior schema.
- [x] Run focused storage tests to PASS. Migration undo uses the existing pre-upgrade backup before new writes; retain additive data after use rather than silently downgrading or deleting it.

## 2. Core artifact API and tool

- [x] Observe RED for authenticated session-scoped save/list/get, cross-session denial, model tool provenance and replay.
- [x] Wire the artifact store, tool, metadata-only events and compaction retained IDs. Keep tool output to references, not full content. Use the existing hook/policy pipeline and memory/fake-provider fixtures.
- [x] Run affected API/engine/CLI/lifecycle checks to PASS.

## 3. Focus web UI and safe artifact previews

- [x] Observe RED for rail collapse, back/forward, source-bound context loading, shared session state, previews and reopen.
- [x] Wrap the mounted chat in editor-themed Focus chrome. Context includes admitted spec/tasks, changed files and artifacts. Reuse existing safe renderers and scoped host navigation.
- [x] Add inline artifact previews and native open-beside by opaque session/artifact IDs. Check keyboard and narrow-layout states, late responses and Core reset.

## 4. Native layout toggle

- [x] Observe RED for entering/exiting/closing Focus, repeated toggles, command failure and layout restoration.
- [x] Add group-20 native commands and title-bar toggle using pinned Code-OSS services; reuse the editor chat panel and retain hidden views. Preserve other editors and their groups, with no extension setting rewrites.
- [x] Add packaged Focus/artifact smoke and four-theme accessibility/CSP checks. Use authored temporary workspaces and local fake providers only.

## 5. Completion

- [x] Align design, guide, task/status/README and platform follow-ups; retain requirement/task IDs.
- [x] Run `npm run check`, `npm run check:full -- --ide`, strict spec validation and `git diff --check`. Do not overlap aggregate and GUI runs.
- [x] Request the single final Astra phase-delta review; fix material findings with observed RED→GREEN regressions and green full checks. No second review.
- [x] Mark 11.3 and group 11 complete only after the gate passes. Report omitted platform/live/manual checks; preserve snapshot/ledger and unrelated changes.

## Verification result

Completed on macOS (local), Node 24.21.0, on 2026-11-05. The final full IDE gate passed in 8m 45s: 3,226 Core tests across 489 files, 15 existing skips, 150 script tests, all four-theme desktop/360px browser checks, IDE build and packaged verification. The keychain guard recorded zero loads. The single phase review’s two material findings have RED→GREEN regressions; packaged verification also found and verified the primary title-bar registration fix. Approved fixture changes retain all behavioral assertions. Linux, Windows, live providers, OS credential operations and manual assistive-technology interaction remain unverified. No dependencies or project Git publication.
