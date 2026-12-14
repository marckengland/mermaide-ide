// Task 4.6 (R5.7): the guided hook form. Its live validation walks schemas/v1/hooks.schema.json
// in the webview (Ajv's generated code can't run under the webview CSP), so a table of entries
// checks it accepts exactly what the Core accepts (`hookEntryIssues`: Ajv plus a compiling matcher).
// The form's markup is rendered in Node here; test/a11y/webviews.mjs runs it in Chromium with axe
// and the keyboard.
import { hookEntryIssues } from "@mermaide/hooks";
import type { HookList } from "@mermaide/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EMPTY_FORM, entryFrom, fieldOf, formFrom, HookFormView, type HookFormState, type HookFormViewProps } from "../../webview/hooks/HookFormView.tsx";
import { entryIssues, SCHEMA_TRIGGERS } from "../../webview/hooks/validate.ts";

const LIST: HookList = {
  hooks: [
    { id: "hook:lint/Lint", name: "Lint", description: null, trigger: "PostFileSave", matcher: "\\.ts$", action: { type: "command", command: "npm run lint", timeout: 30 }, enabled: true, scope: "workspace", origin: "mermaide", file: "/w/.mermaide/hooks/lint.json", index: 0, readOnly: null, lastRun: null },
    { id: "hook:kiro/Kiro", name: "Kiro", description: null, trigger: "Stop", matcher: null, action: { type: "agent", prompt: "Check." }, enabled: true, scope: "workspace", origin: "kiro", file: "/w/.kiro/hooks/kiro.json", index: 0, readOnly: "read in place", lastRun: null },
  ],
  problems: [],
  folders: { workspace: "/w/.mermaide/hooks", user: "/h/.mermaide/hooks" },
  starters: [],
  project: { source: "none", files: [], commands: {}, problem: null },
  tools: [{ name: "write", aliases: ["fs_write", "fsWrite"] }, { name: "shell", aliases: ["executeBash"] }],
};

const props = (state: HookFormState, overrides: Partial<HookFormViewProps> = {}): HookFormViewProps => ({
  list: LIST,
  state,
  issues: entryIssues(entryFrom(state)),
  touched: new Set(),
  busy: false,
  error: undefined,
  status: undefined,
  triggers: SCHEMA_TRIGGERS,
  onChange: () => undefined,
  onTouch: () => undefined,
  onEdit: () => undefined,
  onSave: () => undefined,
  ...overrides,
});

describe("the hook form's validation", () => {
  it("takes the schema's triggers and checks each field", () => {
    expect(SCHEMA_TRIGGERS).toContain("PreToolUse");
    expect(SCHEMA_TRIGGERS).toContain("PreCompact");
    expect(entryIssues(entryFrom({ ...EMPTY_FORM, name: "Lint", command: "npm run lint" }))).toEqual([]);
    const empty = entryIssues(entryFrom(EMPTY_FORM));
    expect(empty.map(fieldOf)).toEqual(["hook-name", "hook-command"]);
    expect(entryIssues(entryFrom({ ...EMPTY_FORM, name: "x", command: "y", timeout: "0" })).map((issue) => [fieldOf(issue), issue.message])).toEqual([["hook-timeout", "must be at least 1"]]);
    expect(entryIssues(entryFrom({ ...EMPTY_FORM, name: "x", command: "y", timeout: "soon" })).map(fieldOf)).toEqual(["hook-timeout"]);
    expect(entryIssues(entryFrom({ ...EMPTY_FORM, name: "x", command: "y", matcher: "(" })).map(fieldOf)).toEqual(["hook-matcher"]);
    expect(entryIssues(entryFrom({ ...EMPTY_FORM, name: "x", actionType: "agent" })).map(fieldOf)).toEqual(["hook-prompt"]);
  });

  it("accepts exactly the entries the Core accepts", () => {
    // Each field's valid and invalid variants, crossed with a base entry that's valid.
    const base: Readonly<Record<string, unknown>> = { name: "Lint", trigger: "PostFileSave", action: { type: "command", command: "npm run lint" } };
    const variants: Readonly<Record<string, readonly unknown[]>> = {
      name: ["", "x", 3, undefined],
      description: ["d", "", 1, undefined],
      trigger: [...SCHEMA_TRIGGERS, "OnSave", "", undefined],
      matcher: ["\\.ts$", "^(write|edit)$", "(", "[a-", "", 1, undefined],
      enabled: [true, false, "yes", undefined],
      extra: [true, undefined],
      action: [
        { type: "command", command: "npm test" },
        { type: "command", command: "npm test", timeout: 1 },
        { type: "command", command: "npm test", timeout: 3600 },
        { type: "command", command: "npm test", timeout: 0 },
        { type: "command", command: "npm test", timeout: 3601 },
        { type: "command", command: "npm test", timeout: 1.5 },
        { type: "command", command: "npm test", timeout: "60" },
        { type: "command", command: "" },
        { type: "command" },
        { type: "command", command: "x", prompt: "y" },
        { type: "agent", prompt: "Check." },
        { type: "agent", prompt: "" },
        { type: "agent", command: "x" },
        { type: "script", command: "x" },
        { command: "x" },
        "npm test",
        undefined,
      ],
    };
    const cases: unknown[] = [null, [], "hook", {}];
    for (const [field, values] of Object.entries(variants)) {
      for (const value of values) {
        const { [field]: _dropped, ...rest } = base;
        cases.push(value === undefined ? rest : { ...rest, [field]: value });
      }
    }
    // A few with two fields wrong at once.
    cases.push({ ...base, name: "", matcher: "(" }, { ...base, trigger: "OnSave", action: { type: "agent", prompt: "" } });
    for (const value of cases) {
      const core = hookEntryIssues(value);
      const form = entryIssues(value);
      expect(form.length === 0, `form ${JSON.stringify(form)} vs Core ${JSON.stringify(core)} for ${JSON.stringify(value)}`).toBe(core.length === 0);
    }
    expect(cases.length).toBeGreaterThan(50);
  });
});

describe("the hook form", () => {
  it("round-trips an existing hook and leaves empty optional fields out", () => {
    const lint = LIST.hooks[0];
    if (!lint) throw new Error("fixture");
    const state = formFrom(lint);
    expect(state).toMatchObject({ editing: "hook:lint/Lint", name: "Lint", trigger: "PostFileSave", matcher: "\\.ts$", command: "npm run lint", timeout: "30" });
    expect(entryFrom(state)).toEqual({ name: "Lint", trigger: "PostFileSave", matcher: "\\.ts$", action: { type: "command", command: "npm run lint", timeout: 30 } });
    expect(entryFrom({ ...EMPTY_FORM, name: " Remind ", actionType: "agent", prompt: "Read the README." })).toEqual({ name: "Remind", trigger: "PostFileSave", action: { type: "agent", prompt: "Read the README." } });
  });

  it("labels every field, marks invalid ones once touched, and suggests tool names with their aliases", () => {
    const state = { ...EMPTY_FORM, trigger: "PreToolUse" };
    const html = renderToStaticMarkup(<HookFormView {...props(state, { touched: new Set(["hook-name"]) })} />);
    for (const id of ["hook-edit", "hook-name", "hook-description", "hook-trigger", "hook-matcher", "hook-command", "hook-timeout", "hook-file"]) expect(html).toContain(`for="${id}"`);
    expect(html).toMatch(/id="hook-name"[^>]*aria-invalid="true"[^>]*aria-describedby="hook-name-error"/);
    expect(html).toContain('id="hook-name-error"');
    // The command is invalid too, but untouched: not marked yet.
    expect(html).not.toContain('id="hook-command-error"');
    expect(html).toMatch(/<datalist id="hook-matcher-suggestions">.*value="fs_write".*value="executeBash"/);
    // Only editable hooks can be picked for editing (not the Kiro hook read in place).
    expect(html).toContain("Edit Lint (Workspace)");
    expect(html).not.toContain("Edit Kiro");
    // After a save attempt every problem shows.
    const saved = renderToStaticMarkup(<HookFormView {...props(state, { touched: new Set(["*"]) })} />);
    expect(saved).toContain('id="hook-command-error"');
    // File triggers suggest path patterns; other triggers have none.
    expect(renderToStaticMarkup(<HookFormView {...props(EMPTY_FORM)} />)).toContain('value="\\.(ts|tsx)$"');
    expect(renderToStaticMarkup(<HookFormView {...props({ ...EMPTY_FORM, trigger: "Stop" })} />)).not.toContain("<datalist");
  });
});
