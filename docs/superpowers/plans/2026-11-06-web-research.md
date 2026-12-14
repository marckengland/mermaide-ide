# Task 15.4: web research

Implement R19.1–R19.4 against the accepted Web research design. Keep existing IDs and unrelated working-tree changes. Use the approved conversion dependencies only; no paid requests, browser downloads, or Git publication.

## Implementation steps

1. Add reviewed `settings/research.yaml` configuration, with search disabled by default, exact provider selection, secret references, and optional local Chromium rendering. Test validation and quarantine before runtime use.
2. Add `webfetch` and `websearch`. Extract readable content and convert it locally. Strip hidden and executable content. Check the initial host through normal tool admission, additional hosts through explicit network policy, and every request through Egress. Bound redirects, bytes, time, and result counts. Test local fixtures before implementation; expect RED, then GREEN.
3. Add optional rendering through Playwright and the OS sandbox. Use a fresh profile with no ambient credentials, intercept requests through Egress, deny direct networking and file navigation, and clean up on cancellation. Refuse rendering when enforcement or a configured browser is unavailable. Test real installed Chromium without downloading one.
4. Save bounded, redacted source metadata per session and turn in the Core database. Add migration 17 with backup/downgrade evidence and a read-only session source route. Source records are host-derived, never supplied by the model. Test ownership, duplicate suppression, restart, rewind visibility, and backup.
5. Wire tools into Core and show accessible Sources under each reply. Hydrate and refresh sources using the host API, guarded against stale sessions and reconnects. Use existing external-link handling. Include citation instructions in research tool descriptions without changing stored prompt hashes.
6. Add real-Core, browser, four-theme accessibility, and packaged-app coverage using local fake providers. Run narrow checks while iterating, one fresh whole-change review, then `npm run check:full -- --ide` and relevant generated-document checks. Mark 15.4 complete only after observed success.

## Shared interfaces

Configuration produces reviewed provider and renderer settings consumed at each tool call. Tools produce bounded source records consumed by storage and the authenticated API; the chat consumes only that API and invalidation events. The browser renderer consumes the same guarded request function as ordinary fetch, rather than its own network transport.

## Tradeoffs and review focus

Reuse Readability and Turndown rather than a reader service. Extra redirect or resource hosts require an existing explicit allow rule; approval of one host does not approve another host or port. This makes sites with many resource hosts harder to render until the user reviews their network rules. Search credentials must never follow redirects. Review cancellation, config changes during requests, SSRF/local services, output truncation, replay, secret-bearing URLs, hidden-content handling, and browser sandbox isolation deliberately.

Source metadata introduces a schema migration. The migration only adds a table; the migrator's automatic pre-upgrade backup is the rollback artifact. Verify restoring that backup with the prior schema before considering the change complete. No merge or commit is part of this plan.
