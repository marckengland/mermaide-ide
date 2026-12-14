# @mermaide/plugin-api

Version 1 definitions for Mermaide's isolated Core plugin host. Requires Node 24.21 or later in the Node 24 release line. ESM and CommonJS consumers are supported. Provider types use AI SDK `LanguageModelV4` from `@ai-sdk/provider` 4.0.18.

```ts
import { definePlugin, defineTool } from '@mermaide/plugin-api';

export default definePlugin({ apiVersion: '1', contributions: [
	defineTool({
		name: 'inspect', description: 'Read a declared source file',
		inputSchema: { type: 'object' },
		run: async (_args, api) => api.callTool('read', { path: 'src/main.ts' }),
	}),
] });
```

Bundle this SDK into the plugin entry before creating a signed `.mpkg`. The manifest declares filesystem, network, shell, and named-secret capabilities. Definitions grant no authority by themselves. Every Core call remains subject to current policy, agent restrictions, exclusions, hooks, checkpoints, and permission review.

Exports are `defineTool`, `defineProvider`, `onHook`, `defineConnector`, `defineContextSource`, `defineUsageExporter`, and `definePlugin`. Context, connector, and usage callbacks run on explicit Core tool invocation. Configuration writes retain review. Usage tools receive Core counters. Hook handlers cannot invoke native tools outside a checkpointed call. Providers retain Core budget/usage accounting and use a bounded, buffered subset of the SDK stream through JSON transport.

Callbacks run in fresh processes, so module state does not persist. Versioned entries permit up to 32 contributions with unique local names. The Mermaide repository's `docs/plugins.md` documents detailed transport limits, supported SDK events, sandbox behavior, and the semver/deprecation policy.
