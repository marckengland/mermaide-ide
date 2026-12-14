# Web research dependency proposal

Task 15.4 implements R19.1–4 and the accepted Web research design. Add these exact existing-design pins to `@mermaide/tools`:

| Package | Version | License | Release date | Purpose |
| --- | --- | --- | --- | --- |
| `@mozilla/readability` | 0.6.0 | Apache-2.0 | 2025-03-03 | Local readable-article extraction |
| `linkedom` | 0.18.13 | ISC | 2026-07-07 | Non-executing local HTML DOM |
| `turndown` | 7.2.4 | MIT | 2026-04-03 | Local HTML-to-Markdown conversion |
| `playwright-core` | 1.62.1 | Apache-2.0 | Existing installed version | Optional control of a user-installed local Chromium browser |
| `@types/turndown` | 5.0.6 | MIT | 2025-10-26 | Development-only TypeScript declarations |

The first three versions are specified in design.md. Playwright Core reuses the version already installed through the repository's Playwright 1.62.1 test harness. It adds no bundled browser, automatic browser download, service account, or reader endpoint. The optional renderer remains off unless configured, uses an isolated disposable profile, runs through the OS sandbox, and fulfills HTTP requests through Core egress. Requests outside the authorized host require explicit policy permission. Search credentials stay in named secret references.

Registry metadata was checked read-only on 2026-11-06. New transitive packages remain subject to the repository's age, license, vulnerability and inventory checks; this proposal grants no policy exception or additional version upgrade. Existing Node and React pins remain unchanged. Refresh license artifacts and dependency inventory from their generators, then run focused tests and the full macOS gate. Stop if the accepted inputs fail those checks.

Rollback preserves existing declarations and lock bytes in the phase's local pre-change snapshot. Dependency changes remain uncommitted. No paid search calls, credentials, browser installation, Git publication or unrelated dependency updates are included.
