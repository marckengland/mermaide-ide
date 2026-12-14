# Core plugin host

Tasks 20.2 and 20.3 supply the isolated host and versioned author SDKs for reviewed, fully signed `.mpkg` plugins. The public SDKs are [@mermaide/extension-api 1.0.0](https://www.npmjs.com/package/@mermaide/extension-api/v/1.0.0) and [@mermaide/plugin-api 1.0.0](https://www.npmjs.com/package/@mermaide/plugin-api/v/1.0.0). The [signed registry](registry.md) and [Marketplace](marketplace.md) supply package trust and the reviewed installation interface. See the [package format](packages.md) and [design](../.kiro/specs/mermaide-ide/design.md#what-can-be-published).

## Review and activate a package

An embedding host receives `RunningCore.plugins` on a normal Core. Diagnostics-only and CI-owned runs omit it. The production `core/plugin-host.mjs` module also exports `PluginRuntime`, `Sandbox` and broker adapters for embedding; it is an internal interface, without SDK compatibility guarantees.

Call `review(bytes, trust)` with independently trusted publisher and marketplace keys. Publisher integrity alone is insufficient. Review checks signatures, the matching passed-scan statement and capability syntax without executing package code. Present the returned manifest, exact archive digest, capability declarations and added update capabilities to the user. Call `load(review.id, review.digest)` only after their confirmation. Review IDs expire after five minutes, belong to that runtime and work once. Updates require a new review even when capabilities stay unchanged. A returned review object cannot change its saved approval.

Loading starts a restricted process to discover tool metadata, then stops it. Each invocation starts a fresh process; at most one runs for each plugin. `unload(id)` aborts its invocation and removes its tools. `invalidate()` revokes current tools and pending reviews. `close()` waits for loading and active workers to drain. Uncertain calls are never replayed automatically.

In the IDE, use [Marketplace](marketplace.md) to inspect exact package contents, capabilities and update changes before confirming installation. The review service enforces the same package admission beneath that interface.

## Legacy entry contract

A plugin's manifest uses `type: "plugin"` and a package-relative JS `main`. The module exports `tools`, or `default.tools`:

```js
export const tools = [{
  name: "inspect",
  description: "Read a declared project file",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async run(args, api) {
    return api.callTool("read", { path: "src/main.ts" });
  },
}];
```

A result has `output: string` and optionally `isError: boolean`. Core computes tool names and effects, retains native edited-file metadata and redacts output. Plugins cannot mark output trusted or supply privileged source metadata. Metadata discovery cannot use the broker or network. Console diagnostics are discarded, and protocol failures produce generic errors.

The legacy tools export remains supported and emits a deprecation warning when loaded. New plugins use the versioned SDK described below. Module globals do not persist between invocations.

## Capabilities and Core admission

Filesystem declarations use `${workspace}`, `${package}` or `${data}`, optionally followed by a literal relative path. Traversal, globs, scope escapes and writes to immutable package content are refused. Existing directory scopes include descendants; a declared nonexistent file stays an exact file scope. Every broker action is checked against its canonical destination again at use time.

`api.callTool` supports native `read`, `write`, `edit` and `apply_patch`, plus `data_read`, `data_write` and `shell`. Private data survives invocations in that plugin's own data directory; data writes do not masquerade as workspace edits. Core derives actions from native tool arguments, applies current policy, Core-data/config exclusions, agent names/tags and write scope, and hooks, and asks through ordinary one-use permission cards. Parent plugin effects retain checkpoints, journals and supervised review. A capability declaration cannot override a Core denial.

Shell requests accept one literal system command from `/bin` or `/usr/bin` that matches a declared shell pattern. Wrappers, expansion, assignment, redirection, compound commands, background jobs and argument globs are refused. Commands get only their reviewed filesystem scopes and cannot fork or run other executables. Network is unavailable to brokered shell commands. Writable shell scopes must be existing directories and require Core change tracking. Commands that need descendant processes are unsupported.

`api.secret(name)` requires an exact declared environment-reference name and an explicit Core permission answer for that request. Core and launcher authority names are reserved. Values resolve through the existing keychain/environment lookup, enter the redactor before reaching the worker, and never enter permission-card details or hook output. Plugins remain responsible for what they do with deliberately shared secrets, including sending them to declared, admitted destinations.

The worker's `fetch(url, options)` and `api.fetch(url, options)` wrappers send bounded text requests over JSON-RPC. Core owns the Egress proxy and HTTP client; the worker gets no TCP grant. Names and ports must match declarations and current Core policy. Each redirect opens a fresh proxy admission; cross-origin redirects drop authorization/cookie headers. Egress still checks DNS/private-address rules, local-only settings and cancellation. Invocation cancellation closes proxy connections. Each invocation permits at most sixteen admissions and each fetch follows at most five redirects.

The internal wrapper accepts a string/URL plus `method`, `headers` and a string `body`. Request bodies are capped at 256 KiB characters and response bodies at 512 KiB bytes, within the stricter transport frame limit. Binary/streaming bodies, `Request` objects, per-request signals, WebSockets and arbitrary Node HTTP/socket clients are unsupported. Unknown wrapper options fail instead of silently changing semantics. The worker's global `fetch` is this wrapper; importing another client cannot escape the OS network denial.

## Isolation and limits

Node permission flags allow reads of immutable plugin and bootstrap files, with no direct workspace writes, child processes, workers, native addons, inspector or WASI permissions. The inherited environment is replaced. Node flags alone do not contain hostile code: a mandatory OS profile also denies private/workspace reads, direct network access and arbitrary execution. Narrow public system/runtime libraries are readable for process startup; private host configuration is not granted.

Execution is currently verified only with macOS Seatbelt. Unsupported mechanisms fail closed. Linux and Windows execution remain in backlog 27.10 and 27.2.

Limits are four loaded plugins, four pending reviews, thirty-two versioned contributions per plugin (sixteen tools for legacy entries), 1 MiB per JSON-RPC frame, 64 broker requests and 8 MiB combined RPC per invocation, five seconds for metadata loading and twenty-five seconds for a worker invocation. The outer Core tool retains its thirty-second deadline, leaving time to drain broker callbacks and retain edit metadata. The JS heap limit is 128 MiB. It does not bound native allocations or total RSS. Processes and proxies close on completion, cancellation, protocol failure and unload.

This host does not supply background subscriptions or hard OS memory quotas. Linux/Windows execution and live vendor interoperability remain unverified. Host tests use disposable keys, fake secrets and local peers without paid model calls. The [registry guide](registry.md) separately records production signing and revocation controls; SDK publication is recorded below.

## Author a Core plugin

`@mermaide/plugin-api` 1.0.0 exports `definePlugin`, `defineTool`, `defineProvider`, `onHook`, `defineConnector`, `defineContextSource`, and `defineUsageExporter`. All definitions require a local name and description. Names are unique within a plugin. Export the result of `definePlugin({ apiVersion: "1", contributions })` as the entry's default export.

The [sample plugin](../samples/plugin-api/index.ts) defines every contribution type. Bundle the SDK and any provider SDK into the JS entry before packing it. `.mpkg` archives do not grant access to the author's `node_modules`. The public packages contain JavaScript and TypeScript declarations and have no dependency on private Mermaide workspace packages.

Every operation callback receives `PluginContext`. Its `callTool`, `secret`, and `fetch` methods use the existing broker. Registration never grants additional capabilities. Context sources, connector proposals, and usage exporters are explicit tools in the normal Core tool list. Their names use `plugin_<package identity hash>_<local name>`, and their effects come from the package's reviewed capabilities. Context stays untrusted. Connector callbacks can propose content or write through the broker, but configuration remains quarantined until its existing review gate is satisfied. These callbacks do not install background watchers or implicitly import configuration.

Usage exporter tools receive the current session's usage rollup from Core, rather than model-supplied arguments. The rollup includes reported counters, cost subtotals, and incomplete/truncated indicators. It contains no prompt or response text. Sending that data still requires declared network destinations and ordinary Core permission admission.

`onHook` callbacks run at the matching Core hook trigger. They return ordinary output text or JSON containing `permissionDecision`. `deny` blocks the operation. `ask` also blocks and requires review rather than silently allowing it. Context is redacted and marked untrusted. Hook callbacks have no broker authority outside a checkpointed tool invocation. Core skips only callbacks attributed to that plugin's exact active session, turn, and tool invocation. A busy worker in another invocation fails the hook closed. Timeouts, unloads, and process failures become bounded hook outcomes. Post-tool output becomes feedback, and compaction/task output uses the existing reminder path. Native hooks and Core policy remain in force.

A provider's `createModel(modelId, context)` returns an AI SDK `LanguageModelV4`. Configure a catalog provider with the contribution's generated `plugin_…` name and add its models/prices through the existing reviewed catalog settings. The normal provider client performs budget admission, normalizes usage, and captures cost. Unloading the plugin invalidates captured callbacks and refuses further inference. Plugin providers cannot invoke native tools while a model call is running. Their network and secret requests retain declared scopes, current policy, agent restrictions, and explicit secret consent.

The provider transport buffers a bounded SDK stream in the isolated worker. It supports text, reasoning, tool-input/call, finish/usage, stream-start, response metadata, raw, and error parts. It rejects unsupported parts and malformed counters. It permits at most 4,096 parts and 700,000 serialized characters, within the host's stricter frame/deadline limits. It does not provide live token streaming or media-generation parts. Request options cross a JSON boundary; arbitrary SDK `Uint8Array` or `URL` instances and `Date` response metadata do not retain their JavaScript classes. Current Core image prompts use base64 strings. The global `fetch` wrapper accepts string, URL, or Request inputs, text bodies, headers, method, and a signal. Core cancellation terminates the invocation and its connections. A plugin-created per-fetch signal is checked before dispatch and after the response; it does not independently cancel an admitted Core request.

## Extend the IDE

Install the types from `@mermaide/extension-api` 1.0.0. Await `vscode.extensions.getExtension("mermaide.mermaide").activate()`, then call `requireApi(exports)` to negotiate major 1. The extension exports `MermaideApi` with `extensionApi: "1"`. The [sample extension](../samples/extension-api/index.ts) registers all five kinds of integration.

Registration IDs use an extension-qualified name such as `sample.notes`. Duplicate IDs are rejected. Every registration returns a disposable. Add those disposables to your extension context. Disposal removes command and board entries and invalidates issued references; unload cancels the host's callbacks. One failing session-event listener does not interrupt other extensions.

- `registerChatReference` registers a picker action. The provider returns text and workspace-relative source paths. The host attaches an issued chip, checks exclusions on resolution, and sends its provenance through Core's aggregate-reference checks.
- `registerSlashCommand` adds a namespaced command to the chat slash menu. It returns local text output without starting a model call. Existing request IDs retain the composer's duplicate-execution protection.
- `registerBoardSource` adds read-only cards to the Task Board. Status is one of `queued`, `working`, `waiting`, `review`, or `done`. External cards have unknown cost and no native Open, Stop, Review, or Merge actions. A failing source leaves native cards available and displays a source warning. Long titles retain their full text in the bounded reason field; total card capacity stays at 1,000.
- `registerView` registers a local text view. Its output is displayed as plaintext and receives no webview/Core route grant.
- `onSessionEvent` receives only the event type and session ID. Read ports list session summaries and specs and return aggregate usage with incomplete totals represented explicitly.

Use **Mermaide: Open Extension Contribution** to open registered picker and view actions. Registration/disposal refreshes the chat menu and board without inventing Core journal events. The API does not return bearer tokens, arbitrary Core RPC, secret values, or mutable Core services. VS Code extensions still run under VS Code's existing extension-host trust model; they are not isolated `.mpkg` workers.

## Check compatibility before release

Run `npm run check:apis`. It builds both packages, compares exported declarations with [the API release record](../samples/api-releases.json), creates local tarballs, installs them offline into a temporary consumer outside the workspace, and compiles/runs the samples. `npm run check` runs this gate before typecheck. The full gate also tests the isolated worker and a real client extension in the packaged IDE.

API versions follow semver. Add compatible declarations in a minor release and keep existing behavior. A changed or removed declaration requires a new major. Before removing behavior, publish at least one minor release with a visible warning and record its version in the release record's `deprecations` entry. The compatibility guard rejects a major removal without that earlier minor record. It conservatively treats a changed interface declaration as breaking, including changes that a more detailed type-compatibility analysis might accept.

The initial declaration record preserves the published 1.0.0 APIs. Later release records must preserve reviewed history. `node scripts/sdk-compat.mjs --record` is for preparing that initial record, not bypassing a released compatibility obligation. No npm upload is performed by the checks, builds, or package commands. Registry publication is a separate reviewed action after verification.

## Install through Marketplace

The [Marketplace view](marketplace.md) reviews exact package bytes and capabilities before invoking this runtime. Signed `connector` and `model-provider` packages use the same isolated host, with metadata restricted to the declared contribution kind. Retained tool/provider/hook handles recheck Marketplace admission on every invocation, so an expired approval or withdrawn workspace trust cannot keep executing through an old reference.

Related: [package authoring](packages.md), [Marketplace](marketplace.md), [architecture](architecture.md), and [all documentation](README.md).
