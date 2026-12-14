# Use web research

Ask Mermaide to fetch a page by URL. Core's `webfetch` tool extracts readable content and converts it to Markdown locally. It does not send pages to a reader service. When an answer uses fetched content, the agent is instructed to cite its source URL. The chat also shows a **Sources** list recorded by Core, independently of the model's answer.

## Enable search

Create `.mermaide/settings/research.yaml` in the workspace, or `settings/research.yaml` in your user configuration directory. Workspace configuration takes precedence. Review its exact contents through **Skills** before use; later edits require another review.

Choose one provider. Search is disabled when configuration is missing, invalid, or awaiting review.

For Brave:

```yaml
version: 1
search:
  provider: brave
  apiKey: '$env:BRAVE_API_KEY'
```

For Exa:

```yaml
version: 1
search:
  provider: exa
  apiKey: '$env:EXA_API_KEY'
```

Supply the named variable in Core's launch environment, or store it in the existing authenticated secret API as `env:BRAVE_API_KEY` or `env:EXA_API_KEY`. A stored reference takes precedence over the launch environment. Configuration accepts references only; keep the actual key out of YAML, prompts, and tracked files. This release has no separate research-key entry form.

For a self-hosted SearXNG instance with JSON search enabled:

```yaml
version: 1
search:
  provider: searxng
  endpoint: http://127.0.0.1:8888/search
```

The adapter contracts follow the [Brave Web Search reference](https://api-dashboard.search.brave.com/api-reference/web/search/get), [Exa Search reference](https://exa.ai/docs/reference/search), and [SearXNG Search API](https://docs.searxng.org/dev/search_api.html). Brave queries are limited to 600 characters and 75 words before dispatch.

Ask the agent to search after review. `websearch` returns up to 10 results, with URLs and snippets. Search provider charges are separate from model-token budgets. Mermaide does not check a Brave or Exa account balance before a search.

## Allow network destinations

Research uses ordinary network permission cards, agent restrictions, hooks, Core Egress, proxy settings, certificate settings, and local-only mode. Custom agents need the `web` tool category.

An approval covers one exact host and port. A redirect or rendered resource on another host needs an existing explicit allow rule. Otherwise Core refuses that destination. It does not silently expand a one-time approval. Brave and Exa use their fixed API endpoints; credential-bearing search requests never follow redirects. Default ports are explicit in permission targets (`:443` for HTTPS and `:80` for HTTP). Page fetches send no browser cookies or authentication headers.

## Render a JavaScript page locally

Ordinary page conversion does not start a browser. For JavaScript-only pages, this release supports optional local Chromium Headless Shell rendering on macOS. Supply an already-installed executable; Mermaide does not download a browser.

```yaml
version: 1
rendering:
  enabled: true
  executablePath: /absolute/path/to/chrome-headless-shell
```

Review the file, then ask the agent to fetch with `render: true`. Full GUI Chrome is not supported by this renderer. Linux and Windows rendering remain unavailable until the required isolation is verified there.

Core copies only the browser runtime assets into a private disposable folder and runs it under Seatbelt. Its process tree can write only there; home, workspace, configuration, and Core data reads are denied. A PID-bound Mach service lets the browser's own children start. Direct browser networking stays denied. Core intercepts page requests and fetches allowed HTTP resources through Egress without browser credentials, request bodies, downloads, service workers, or WebSockets.

The outer OS sandbox confines the disposable worker; Chromium's nested sandbox is disabled because it cannot start inside Seatbelt. Each rendered fetch pays the cost of copying and starting that local runtime. Startup or enforcement failures refuse rendering.

## Inspect and replay sources

**Sources** appears below the reply. Titles are escaped text; links open through the editor's normal external-link handling. Search results and fetched pages for the same URL share one displayed link. The list records which sources were returned, rather than proving that each claim in the answer is supported.

Source metadata is private conversation data in `core.db`. It survives restart and portable backup, remains scoped to its session and turn, and follows rewind visibility. Common credential-bearing query parameters and decoded known secrets are removed from displayed and stored source URLs. Egress audit records contain hosts and byte counts, without page bodies or search queries.

Fetched content remains untrusted even after hidden elements, scripts, and forms are removed. The engine wraps it in its existing untrusted-context boundary. Non-rendered extraction removes HTML hidden attributes, inline visibility styles, and simple local CSS visibility rules; it does not reproduce a full browser's layout engine. Rendered extraction also checks computed visibility.

Responses are capped at 2 MiB after decompression. Markdown content is limited to 48,000 characters, followed by a truncation label when needed. Redirects are limited to five. Rendering additionally caps resource requests at 40 and resource bytes at 8 MiB while streaming, then cancels and drains remaining requests on any exit. Secondary top-level browser navigation is refused; fetch the destination URL explicitly instead. Source storage allows 100 records per turn and 1,000 per session; exceeding the quota fails the research result rather than silently dropping sources.

## Restore a database from before this feature

Migration 17 adds research source storage. The migrator saves `core.db.bak-16` before upgrading a version-16 database. To use a version-16 binary again, stop all Cores for that workspace and restore a copy of that backup through the existing storage recovery process. Keep the upgraded database separately if you need its newer conversations. Do not delete the migration record or force an older binary to open the upgraded database. The migration's backup/restore regression verifies the old schema and retained session data.

Live Brave/Exa accounts, arbitrary third-party sites, and manual screen-reader use are outside the local fixture checks. No paid search or model calls are needed to verify this feature.
