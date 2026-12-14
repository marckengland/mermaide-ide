# Set up Mermaide

Mermaide offers setup once in a new profile when the Agent Core starts. To return
to setup, run **Mermaide: Set Up Mermaide** from the Command Palette. Closing a
prompt stops setup. Choices you already applied remain saved.

## First-run checklist

```mermaid
flowchart LR
    Profile[Keep or import editor preferences] --> Provider[Save and check a provider key]
    Provider --> Roles[Choose model roles]
    Roles --> Trust[Review workspace and agent configuration]
    Trust --> Chat[Start a chat or spec task]
```

| Step | Confirm before continuing |
|---|---|
| Editor profile | The preview contains only preferences and shortcuts you want |
| Provider | The saved credential passes its model-list check |
| Roles | The selected models exist in your catalog and you can access them |
| Trust | You reviewed the workspace and the exact agent-config changes |

Setup can finish with an unavailable provider or pending config review. Those items still need attention before the affected work can run.

## Import an editor profile

1. Choose a detected VS Code, Cursor, or Kiro stable profile, or keep your current
   Mermaide settings.
2. Read the read-only import preview in the editor. It lists preferences and shortcuts to
   add, detected extension IDs, and skipped entries.
3. Choose **Apply reviewed editor import** to save the displayed changes.

Existing Mermaide settings and shortcuts take precedence. The importer preserves
comments in your current JSONC files. It checks the source and destination again
before writing. Save or revert unsaved settings and keybindings before importing.
If either file changed, rerun setup to prepare a new preview.

The importer accepts a limited set of editor appearance, indentation, and file
preferences. It imports supported built-in editing and navigation shortcuts without
arguments. It excludes provider keys, tokens, terminal environments, task settings,
automatic code actions, extension configuration, and arbitrary command bindings.
Review skipped entries and configure anything else yourself.

To import extensions, choose **Check Open VSX availability**. This contacts
`open-vsx.org` only after you choose it. Metadata requests pass through the Agent
Core, use its proxy and network policy, and appear as registry traffic in the
Privacy audit log. Core local-only mode disables them even if the registry host
is in the allowed-host list. The result lists extensions with verified
publisher namespaces and extensions that are unavailable or unverified. Select the
extensions you want, then confirm installation. Extensions execute code in the IDE.
The installer rechecks each namespace and version before installing that version.
Failures remain in the result preview. The importer checks the live network and
gallery policy before each registry request and installation. Turning on local-only
mode during setup stops later requests and installations.

Extensions that declare dependencies or extension packs require manual review and
remain uninstalled. The result preview identifies this reason separately from
missing or unverified extensions. The native public installer expands dependencies
and packs automatically, so this importer accepts only extensions with no declared
install closure. Manage dependency-bearing extensions separately in the Extensions
view after reviewing every extension involved.

Automatic import also requires a universal package with only a universal download
entry. Platform-specific packages, mixed platform variants, and incomplete platform
metadata require manual review. A universal default lookup does not establish that
the native installer would choose that same package. These entries stay uninstalled
and appear in the preview with a platform-review reason.

Extension import checks at most 200 IDs per run. Remaining entries are listed as
unavailable or unverified. Local-only mode and a custom gallery disable this import
path. Use the Extensions view to manage those installations separately.

## Add providers and choose roles

1. Choose a provider, then **Save a key and validate it**. The password input sends
   the key to the authenticated Agent Core. The Core stores it in the OS keychain.
   The extension does not save keys in editor settings or its state.
2. Read the model-list validation result. This check does not generate a paid model
   response. For existing credentials and local providers, choose **Validate the
   current provider**.
3. Add another provider or continue to role presets.
4. With one provider, choose **Use <model> for built-in roles** to use the same
   model for chat, spec drafting, and task execution. The picker offers models
   from the provider's list that match the catalog and permit tool use. You can also choose a bundled preset or keep your
   current roles.

The single-model choice replaces the built-in user role chains. Custom roles
and reviewed workspace overrides still apply. Model-list validation confirms
that the provider lists the model. Generation remains subject to the provider
and Core's network policy.

A failed key check leaves the stored key available for correction. Run **Mermaide:
Open Models and Providers** to retry or remove it. Local-only enables the network
restriction before applying its role preset and clears previously allowed hosts. Choosing a cloud preset later does
not turn that restriction off. Review it in **Mermaide: Open Privacy**.

## Save a key from Models and Providers

Use this path if you skipped setup or need to replace a key:

1. Open the Command Palette and run **Mermaide: Open Models and Providers**.
2. Find the provider, such as OpenAI, and choose **Add key** (or **Replace key**).
3. Enter the key in its password field, then choose **Save**. Typing it alone does not save it.
4. Wait for the automatic check. Use **Check key** to retry after correcting a problem.

The form clears after submission. A failed check does not remove the saved key. Check the provider result before starting a chat; use **Remove key** if you no longer want that credential stored. Never put the key in chat, a screenshot, a tracked file or a bug report.

For a default model such as `openai/gpt-6.1-sol`, see [choose a default model](models.md#choose-a-default-model). A preset is a starting point; it does not prove your account can use every model in its chains.

## Choose connectors and review trust

For each detected connector, keep its current mode or choose a supported mode.
Confirm each change before it applies. `off` ignores the connector. `read` reads
configuration in place. `import` copies supported files once and turns the
connector off. `sync` synchronizes supported workspace files in both directions.
The prompt only offers modes supported by that connector.

Setup does not grant native workspace trust or approve agent configuration. Choose
**Manage Workspace Trust** to inspect the IDE's trust controls. Choose **Review
workspace agent config** to open the existing safety review panel for hooks, MCP
servers, skills, and other detected agent config. Prepare each review, inspect its
exact file changes and scanner findings, and approve only the plan you reviewed.
Pending or changed executable config remains disabled under the Core's R26 policy.

You can finish setup while config review is pending. Run **Mermaide: Review Agent
Config** to return to the review panel. Finishing setup records that the setup
prompts were completed. It does not certify that a provider works or config is
trusted.

Related: [migrate a Kiro project](migration.md), [model roles](models.md), [skills and config review](skills.md), [spec workflow](spec-workflow.md), and [all documentation](README.md).
