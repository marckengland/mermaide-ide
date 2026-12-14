# Migrate an existing Kiro project

Open your existing project in Mermaide. Keep `.kiro/` in place until you have
reviewed what Mermaide detects. The first-run editor import handles your editor
preferences and extension list. Project configuration uses connectors separately.

1. Run **Mermaide: Set Up Mermaide** to import supported Kiro editor preferences,
   shortcuts, and selected extensions. Review the skipped entries in the preview.
2. Add your model providers and select a role preset. Kiro credentials do not move
   into Mermaide. Enter each provider key through Mermaide's password input.
3. Review the Kiro connector's detected scopes. Choose `read` to keep supported
   configuration in place, `import` to copy it into `.mermaide/` once, or `off` to
   ignore it. Choose `sync` only when offered and when you want changes written
   back to the source workspace files.
4. Run **Mermaide: Review Agent Config**. Inspect hooks, MCP servers, skills, and
   scanner findings. Prepare and approve each exact config review before enabling
   executable config. Changing a reviewed file requires another review.
5. Open the Specs view and check the specs under `.kiro/specs/`. Requirement IDs,
   task IDs, and task status stay in the existing spec documents. Review any
   connector warnings or unmapped entries before proceeding.
6. Run **Mermaide: Review Project Commands** to review the project's build, test,
   typecheck, and lint commands. A repository's existing command configuration does
   not grant permission to execute it.
7. Start a supervised session. Review its proposed edits before accepting them.

Mermaide configuration in `.mermaide/` takes precedence over connector content in
the same scope. Import does not make unsupported items equivalent to their Kiro
originals. The connector panel reports items it cannot map. Keep a project backup
or use version control before choosing import or two-way sync.

Mermaide does not copy Kiro authentication, private extension binaries, or secret
stores. Extensions absent from verified Open VSX namespaces remain uninstalled.
Native workspace trust and exact-content agent config approval remain separate.
Use [Set up Mermaide](onboarding.md) for setup details and limits.
