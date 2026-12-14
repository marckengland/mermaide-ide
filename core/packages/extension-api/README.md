# @mermaide/extension-api

Version 1 types and runtime negotiation for the Mermaide IDE extension API. Requires Node 24.21 or later in the Node 24 release line. ESM and CommonJS consumers are supported.

```ts
import { requireApi } from '@mermaide/extension-api';

const api = requireApi(await vscode.extensions.getExtension('mermaide.mermaide')!.activate());
context.subscriptions.push(api.registerSlashCommand('sample.hello', {
	description: 'Say hello locally',
	run: async args => 'Hello ' + args,
}));
```

`MermaideApi` exports `registerChatReference`, `registerSlashCommand`, `registerBoardSource`, `registerView`, `onSessionEvent`, and read-only session/spec/usage ports. Registration IDs are extension-qualified. Dispose registrations with the extension context. Callback signals abort on disposal, and late results are refused.

Board statuses are `queued`, `working`, `waiting`, `review`, and `done`. External cards do not acquire native task actions or inferred costs. Reference providers include workspace-relative paths so Core can apply exclusions. Local command and view output is bounded to 100,000 characters.

The API follows semver. A breaking change requires a new major and a warning in at least one earlier minor release. The Mermaide repository's `docs/plugins.md` documents lifecycle, contribution behavior, and compatibility checks. No Core token or arbitrary RPC port is exposed.
