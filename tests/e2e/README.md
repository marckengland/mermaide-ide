# tests/e2e

Planned: Playwright end-to-end tests against a built Mermaide app. None exist yet.

Until then, the built app is checked by `npm run verify:ide` (`build/scripts/verify-build.mjs`: version, Open VSX install, no Copilot, no Microsoft hosts), and the webviews by `npm run test:webviews` (Playwright and axe in headless Chromium, in `npm run check:full`).
