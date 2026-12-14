# Agent Focus and session artifacts

Use **Mermaide: Toggle Agent Focus** from the command palette or the title-bar layout controls. Focus uses the existing editor chat, with a session rail and context panel. **Classic editor** restores the previous sidebar, auxiliary bar, panel and activity-bar visibility and surviving editor-group sizes. Existing tabs and unsaved buffers stay open. Closing the chat editor also exits Focus. A window reload restores the saved classic layout before another Focus transition.

The editor chat stays mounted while you switch layouts. Its draft, attachments, scroll position and selected session remain available. The sidebar keeps its own mounted composer; opening Focus does not transfer a sidebar draft into the editor composer. Both chat surfaces share sessions, messages, streaming and attention through the host store. Answering an attention card in either surface resolves it in both.

Use **Collapse session rail** to make more room. **Back** and **Forward** revisit session selections, including selections made in classic chat. Deleted sessions are skipped. The context panel lists workspace specs by their full source root, declared tasks from the read-only Spec Map, and files recorded by the current session's review history. It does not run a model to populate context. Spec Map limits and omitted-node counts remain visible; task declarations alone do not prove verification.

## Save and reopen artifacts

Artifacts belong to a session. Open **Artifacts**, then **Save artifact**, choose a kind and supply a title and content:

| Kind | Input and preview |
|---|---|
| Document | Markdown, using the chat's safe renderer |
| Diagram | Mermaid, using the existing guarded diagram renderer |
| Code | Plain code with an optional language for highlighting; never executed |
| Image | A PNG file, at most 4 MiB, with bounded dimensions and validated chunk checksums |

Saved entries reopen an inline preview. **Open beside chat** opens a read-only native webview after the host re-reads the exact session/artifact IDs from Core. A delayed read is discarded if Core resets or the originating chat closes. This action does not write a workspace file. Documents, diagrams and code are limited to 256 KiB after text redaction. Each session can store at most 100 artifacts and 32 MiB of decoded content. HTML documents, SVG, animated PNG and other image formats are not supported.

The model's `artifact` tool can save, list and read artifacts in its own session. Core supplies its turn and retry identity. Creation is immutable: retrying the same operation returns the saved entry, while changing its payload under the same operation key is rejected. Text and titles use Core's redactor before persistence and again on read. Image pixels and embedded image metadata are not subject to OCR or text redaction.

## Persistence and recovery

Artifacts live in the workspace session database, rather than the project tree. They survive Core restarts and are included in the existing portable session backup. Removing a session also removes its artifacts; there is no separate artifact-delete action. Compaction retains their IDs without embedding their full content in its summary. Artifact list responses and change events contain metadata only; content is fetched when opened.

Migration 14 adds the artifact table without rewriting existing sessions or turns. Before upgrading an existing database, Core creates its normal pre-migration backup. The migration regression restores that backup and compares the original rows. Before any new writes, the previous schema can be recovered from that backup. After new artifacts or sessions have been written, restoring an older backup would lose that newer data; retain the upgraded database and use a compatible build instead. An older build refuses a database with a newer schema.

## Verification boundaries

Task 11.3 uses local fake providers and the memory keychain for its tests. The full macOS gate covers the packaged native toggle, retained unsaved editor/composer state, artifact save/reopen/open-beside, and all four webview themes at desktop and 360px widths. Linux, Windows, live providers and manual assistive-technology interaction require separate evidence. Executable previews, additional image formats and cross-surface draft transfer are outside this implementation.
