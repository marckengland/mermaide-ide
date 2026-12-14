# Session memory implementation plan

> **For agentic workers:** Use superpowers:executing-plans inline. Steps use checkbox syntax for tracking.

**Goal:** Complete task 16.2 as the missing prerequisite of requested task 19.3.

**Architecture:** Markdown entries remain human-editable. A shared local SQLite index stores approval digests and pending proposals independently of entry files. The existing prompt contributor interface injects only currently approved, secret-free, correctly scoped entries within a byte budget. Native Memory UI manages proposals, approval, edits, deletion and explicit model drafting.

**Tech stack:** Existing TypeScript, protocol/Zod, SQLite wrapper, config YAML parser, React webviews and VS Code panels. No dependencies added.

**Spec:** `.kiro/specs/mermaide-ide/tasks.md` 16.2; R23.1–23.3; design P2 Session memory. Task 19.3 follows only after this prerequisite passes full verification.

## Global constraints

Preserve IDs and unrelated changes. No project Git writes or dependency changes. Work in the current checkout because prerequisites are uncommitted, preserving a private baseline. Use Node 24, configured checks and local fake models. Keep shebangs on line 1. Approval is explicit and bound to the exact content/revision; no approval flag in a source file grants trust.

## Review focus

- External edits, links or concurrent writes cannot substitute unapproved memory at a provider boundary.
- Repository entries and pending/rejected/deleted content cannot reach another repository or a model request.
- Secrets are rejected before pending persistence, approval, listing or prompt injection.
- Prompt previews and model retries cannot fabricate application counts or overrun byte budgets.
- Settings, edit/delete/review and drafting remain accessible with keyboard navigation and contain stale replies.

## Tasks

### 1. Store and approval boundary

Files: protocol/src/memory.ts; cli/src/memory/{store,files}.ts; config parser export; focused tests.
Interfaces: MemoryDraft with scope, kind fact/preference/fix, content, evidence and strength; MemoryRecord with revision/digest/status; workspace MemorySettings (enabled=false, byteBudget=8192, topK=20). Shared `dataDir/memory/index.db` uses its own migration 1; approved `configDir/memory/*.md` files carry scope/repo/kind/evidence/strength/updated front matter. Repo identity comes from the canonical Core workspace, never a request. No file is active until its exact digest is approved. Changed files need review again. Global approvals require explicit cross-repository consent.

- [x] Write/run RED schema, approval, rejection, editing, deletion, restart, race, symlink, secret and repository-isolation tests.
- [x] Implement bounded regular-file reads, private ledger, transactional write serialization, atomic file publication and digest validation. Externally changed files fail closed. Pending proposals remain outside active Markdown memory.
- [x] Run store tests GREEN and verify backup/version refusal for the memory ledger on disposable copies.

### 2. Prompt and Core integration

Files: cli/src/memory/runtime.ts; engine prompt summary and request boundary; serve lifecycle; protocol/server routes.
Interfaces: contributor.sections returns ranked approved memory with bounded UTF-8 bytes, no side effects during preview. API listMemory, putMemorySettings, proposeMemory, draftMemory, editMemory, reviewMemory, removeMemory. A draft uses the existing cheap auxiliary path with owning-session/local-only/budget constraints and no tools. Only explicit user verification can support a fix claim; a completed turn alone is insufficient. Record actual dispatch receipts separately from prompt building.

- [x] Write/run RED tests for byte bounds, scope, current-file reread, source changes during awaited preflight, API authentication/conflicts and zero-call inspection.
- [x] Wire fresh memory contributions at model dispatch, token-meter byte information, explicit proposal approval and session-bound cheap drafts. Memory disabled means no injection or automatic model work.
- [x] Run Engine/API integration tests GREEN with local ScriptedModel/loopback fakes.

### 3. Native Memory editor

Files: extension Memory panel/command/grant; webview/memory; ContextGauge byte display; browser and packaged smoke fixtures.
Interfaces: narrow grants only for memory operations and session selection. A review request includes current revision/digest and explicit global consent. Editing removes active approval until reviewed again; delete stops later recall. No raw HTML from entries.

- [x] Write/run RED UI lifecycle, keyboard, stale-reply and four-theme accessibility checks using the existing browser harness.
- [x] Implement the list/editor/review/draft/settings flow using existing controls, CSP and styles. Add l10n strings with the repository generator.
- [x] Verify actual packaged view/edit/reject/approve/delete and memory injection using a local fake provider, with zero provider calls for inspection and review.

### 4. Review and verification

- [x] One fresh final reviewer checks this prerequisite and review focus. Fix important findings with RED→GREEN regressions.
- [x] Freeze source/tests and run npm run check, then MERMAIDE_CHECK_WORKERS=3 npm run check:full -- --ide sequentially.
- [x] Update task 16.2 and public memory usage/status only after observed passes. Run strict spec validation and links. Then start 19.3 in a separate phase against this verified foundation.

## Scope and tradeoffs

Recall is deterministic lexical relevance plus strength, bounded to the existing context interface; no vector database, embeddings, external services or new dependencies. A global source file needs an explicit global approval, and changed source is quarantined. This makes free-form edits require review and leaves semantic recall for later work. Approved memories are context, never tool permissions. Lessons, automatic correction/fix triggers, explicit lesson outcome records and lesson application counts remain task 19.3.
