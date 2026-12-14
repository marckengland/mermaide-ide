# Translate Mermaide

Mermaide ships English. Install a Code-OSS language pack from Open VSX, run **Configure Display Language**, select its locale and restart the IDE. Workbench translations come from the language pack. Mermaide uses a matching community bundle when one exists and otherwise keeps English. A workbench language pack alone does not translate Mermaide-owned messages.

The extension and webviews use the same display language. Changing the agent's reply-language setting does not change the interface language. See [onboarding](onboarding.md) and [model settings](models.md).

## Contribute a community bundle

1. Run `node scripts/l10n-export.mjs` to regenerate the English source messages in `extensions/mermaide/l10n/bundle.l10n.json`.
2. Create `extensions/mermaide/l10n/bundle.l10n.<locale>.json`, using a lowercase locale such as `fr`, `de` or `pt-br`. Copy the English message keys and translate their values.
3. For command titles, view names and setting descriptions, create `extensions/mermaide/package.nls.<locale>.json` from `package.nls.json`. Keep its symbolic keys unchanged.
4. Preserve every numbered placeholder and its count. You can reorder `{0}` and `{1}` to fit the language. Keep model names, command IDs, setting IDs, URLs, credential-reference syntax and user content unchanged.
5. Run `npm run l10n:check` and `npm run check`. Check the actual interface under the selected display language before contributing it. Follow the repository's normal contribution and review rules.

Bundles can be partial. Missing entries fall back to English. Checks reject unknown keys, malformed JSON, empty/non-string values and placeholder mismatches. Message extraction reads TypeScript syntax, including single quotes and static template literals; it ignores comments and dynamic templates. Put changing values in numbered placeholders rather than constructing translated keys dynamically.

For example:

```json
{
  "Sources": "Sources",
  "Remove {0}": "Retirer {0}"
}
```

These are ordinary text replacements. Do not add HTML or JavaScript. Webviews serialize the native bundle as inert JSON and render labels as text. The Mermaide-specific built-in loader tries the language pack's Mermaide bundle, an embedded exact-locale bundle, then parent locales, then English. Invalid runtime entries are ignored. Other built-in extensions keep Code-OSS's normal localization path.

## Verification inputs and limits

The packaged check uses the data-only `MS-CEINTL.vscode-language-pack-fr` 1.131.0 pack from Open VSX, SHA-256 `3abe023cf1e9f7a27052f82eb3dca7afd6f85aa82134c672c3a7f3d1b9a3ab89`. Its manifest has no executable entrypoint, dependencies or extension-pack members. Its readme licenses the strings under [Microsoft's MIT localization license](https://github.com/microsoft/vscode-loc/blob/main/LICENSE.md), retained in `build/licenses/VSCode-loc.LICENSE`. The check installs it in a temporary profile, adds temporary sample Mermaide translations to the disposable built app and restores those files afterward. It does not ship that pack or enable a non-English Mermaide bundle in the developer's profile.

Four-theme browser checks cover translated labels, English fallback, script-like text, keyboard behavior, axe and CSP. They do not establish the linguistic quality of community translations or replace manual screen-reader and bidirectional-layout testing.
