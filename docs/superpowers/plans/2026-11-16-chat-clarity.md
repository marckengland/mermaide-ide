# Clear AI replies and useful visuals

> Execute inline with the test-driven-development and executing-plans skills. One fresh final review covers the complete change.

**Goal:** Native Mermaide chat gives clear answers and uses a table, chart or diagram when it helps the reader.

**Architecture:** Add a versioned shared communication module through the optional manifest `rules` list to the prompt builder's existing stable rules. Preserve agent prompts, safety rules, language selection, user-requested formats and structured outputs. Reuse GitHub-flavored Markdown and strict Mermaid image rendering, including numeric charts. Test synthetic public examples through real OpenAI calls and the production chat renderer.

**Tech stack:** Existing TypeScript, prompt library, ProviderFactory, Core, React Markdown, Mermaid and Chromium. No dependencies or new renderer.

**Spec:** `.kiro/specs/mermaide-ide/requirements.md` R1.6, R1.13, R2.25–30 and R18. Task 5.10.

## Decisions and costs

- Native Mermaid charts and Markdown tables already provide the required formats. Reusing them keeps the CSP and source fallback intact. This makes custom interactive charts a separate feature.
- Communication guidance is a default, not an output postprocessor. User formats and schemas win. Model behavior remains probabilistic, so the live examples supplement deterministic tests.
- Use an isolated temporary workspace and synthetic public examples. No project source, personal conversation, DeepSeek credential or production signing key enters live prompts.
- OpenAI calls are opt-in and bounded. Read credentials privately from the environment or Mermaide keychain. Never write keys to tracked files, arguments, logs or reports. Missing credentials leave live verification pending rather than passing.

## Review focus

1. The style default must not override strict JSON, user language, safety or agent tool permissions.
2. A simple fact should stay prose rather than acquire a decorative chart.
3. Numeric charts need true values, readable units and a textual explanation.
4. Open or invalid Mermaid fences must retain the existing safe source fallback under production CSP.
5. Live test errors must not expose credentials, send repository content or claim a skipped test passed.

## Steps

- [x] Add failing prompt-assembly tests, then the shared module and stable rule integration. Keep language and precedence assertions intact when updating their expected full rule text. Refresh only generated prompt hashes and sizes; preserve all behavioral assertions.
- [x] Add real-browser table/chart/diagram and fallback checks with the existing renderer. Include an accessible text reading, narrow layout and keyboard access.
- [x] Add an explicitly invoked live quality check with synthetic prose, comparison, numeric-chart, explanation and exact-format cases. Exercise real Core/provider boundaries with bounded requests, report actual usage and inspect the responses.
- [x] Record the accepted standards in requirements/design/tasks without renumbering existing IDs. Run narrow tests, prompt regression, strict specs, full checks and one fresh review.

Publish the verified implementation on its branch with signed-off commits and normal push hooks. Do not open a PR or merge.

## Review and live findings

The final review found three evaluator defects. Regressions now prevent a paid retry from consuming the tool continuation, preserve replies and incurred usage before rendering, and reject reversed categories or invented extra chart series. Strict numeric validation is specific to this corpus; human inspection remains necessary for other valid formats and factual accuracy.

The regular app also exposed a source-built macOS keyring addon that the loader rejected. Disable release stripping for that addon with the existing pinned toolchain, and check its exact built and copied payload without constructing a credential entry. The addon is larger; dependencies and locks stay unchanged. See the native build guide for the upstream defect.

The user selected GPT-6.1 Sol as the OpenAI default. Its documented catalog entry includes standard prices and the long-context cliff; shared presets stay unchanged. The personal default uses that model. All seven live cases passed with complete usage records and catalog-priced cost of $0.01626. The final full gate, including the native-loader fix and requested model update, passed on macOS (local), Node 24.21.0, in 17m 03s: 4,215 Core tests in 751 files, 176 script tests, all webviews, the IDE build and packaged checks. Fifteen existing platform/keychain tests remain skipped. Linux, Windows, manual screen-reader use, invoice reconciliation and general model quality beyond these samples remain unverified.
