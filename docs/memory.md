# Session memory

Memory stores reviewed project facts, preferences and fixes for later sessions. It is off by default. Open **Mermaide: Open Memory**, enable it and save the settings for the current workspace.

## Propose and review an entry

Choose a scope and kind, enter the memory text, evidence and strength, then save a proposal. Saving does not activate it. Review the saved proposal and choose **Approve memory** to allow recall. Global entries require a separate acknowledgement because other repositories can recall them.

You can also select a completed source session and request a model draft. This makes an explicit, budgeted call through the configured cheap role. A fix draft requires your confirmation that the fix worked. Generated text remains a proposal until you approve it. Viewing, editing, approving, rejecting and deleting entries make no model calls.

Only approved entries whose source still matches the reviewed content can be injected. Editing an entry removes its approval. Rejecting or deleting it prevents later recall. Repository entries stay within their original workspace; pending and rejected global proposals remain private to their proposing workspace. Memory text is context, and grants no tool permissions.

## Files and recall

Approved sources are human-editable Markdown files in the user configuration directory's `memory/` folder. The editor shows each source path. Front matter records its ID, scope, repository, kind, evidence, strength and update time. Approval is stored separately in a private local database; adding an approval field to Markdown cannot activate a source. External edits require renewed review. Unsafe files and detected secrets are rejected.

Recall ranks matching words and entry strength, with preferences eligible across queries. It selects whole entries within the configured UTF-8 byte budget and entry limit. The chat context gauge shows the actual recalled bytes. Semantic retrieval and embeddings are not used. A source change during request preparation stops that request so it can be retried with current context.

Settings apply per workspace. CI-owned runs and diagnostic-only Core instances do not open or inject memory.

## Backup and recovery

Portable storage archives include the Markdown sources. They omit `data/memory/index.db` and its sidecars and backups: importing a file must not import permission to inject it. Pending proposals and approval receipts therefore are not portable. After restoring sources, create and review a proposal from each source you want to activate on that installation.

The local approval database has an independent migration history. An upgrade backs up the previous database; an older Core refuses a newer database rather than downgrading it. Keep the local backup if you need to recover approval or pending-proposal state on the same installation.

Lessons, explicit outcomes and application counts extend this foundation in task 19.3.

## Reviewed lessons

Task 19.3 extends the same store with lessons. A proposal includes its trigger, applicability, proposed action, evidence, verification method, source turn and optional superseded entry IDs. Select **Lesson** and a source session to request an explicit cheap-model draft. Review and edit the structured fields before approving it. Repository and global consent rules remain the same.

With `memory_keep` on, Core can filter up to 20 matches for a primary prompt. Uncertain entries stay included. Previews do not count as uses. See [Decisions](decisions.md).

**Propose lessons automatically** is a separate opt-in setting. Correction proposals also require the `correction_detect` point to be on in Decisions. Off, shadow, uncertain and failed decisions do not authorize a proposal. Detection and drafting use normal model budgets. A trigger is claimed durably before model work; interrupted or uncertain background calls are not replayed automatically. You can request another draft explicitly.

The outcome editor starts at **unknown**. Record accepted, rejected, reopened, reverted or failed with evidence and a verification method. Accepting work does not imply it fixed an earlier failure: select the specific **Failure resolved by acceptance** to support a fixed-failure lesson. The source must be a completed, unreverted turn, and the named failure must precede it in the same session. Ordinary completion, silence and acceptance inferred from the next message never establish success. Explicit change-review decisions and Core restoration also produce outcome records.

Reopening, rejection or reversion invalidate lessons that depend on that source. A fixed-failure lesson also binds the accepted outcome revision, so changed evidence needs renewed proposal and review. A global lesson retains its originating workspace's outcome authority when edited elsewhere. Superseded entries retire only when the replacement is approved; self-supersession and simultaneous reactivation are refused.

Confirmed application counts are local to each repository and count a lesson revision at most once per turn after a non-error provider response. Prompt previews and unconfirmed failed calls do not increment them. These are lower bounds on submitted uses, not proof that a model followed the advice. Applicability and action participate in lexical recall and share the same byte budget.

The local ledger also holds outcomes, trigger claims and application counts. These are omitted from portable archives with approvals. Background proposals are limited to four active generations and 32 queued sources per Core; overflow and uncertain triggers can be drafted explicitly. Disabling recall preserves invalidation of already-tracked sources without starting unrelated tracking or model calls. Correction detection quality, live-provider costs and cross-platform operation need separate evidence.
