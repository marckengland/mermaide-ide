// "Mermaide: Create Hook from Description" (R5.5, task 4.6; design: "Creating hooks"). The user
// describes an automation; the Core's `cheap` role drafts the hook (`POST /mermaide/v1/hooks/draft`,
// checked against the schema with one retry); the draft is shown as a diff of the target hook file
// (the VS Code diff editor: nothing is written yet, so there's no checkpoint for change review to
// work from), and only an accept writes it through `POST /mermaide/v1/hooks`. No VS Code APIs
// here: ui.ts supplies the input box, the scope pick, and the diff.
import { HookDraft, type ConfigScope, type SessionId } from "@mermaide/protocol";
import type { CoreCall } from "../chat/store.ts";
import type { HooksModel } from "./model.ts";

type T = (message: string, ...args: (string | number)[]) => string;

export interface HookDraftPorts {
  readonly call: CoreCall;
  readonly model: Pick<HooksModel, "create">;
  /** What the automation should do; undefined when cancelled. */
  describe(): Promise<string | undefined>;
  pickScope(): Promise<ConfigScope | undefined>;
  /** Show the file before and after the hook is added; true to write it. */
  review(draft: Extract<HookDraft, { status: "drafted" }>): Promise<boolean>;
  /** The chat's session, whose pinned local model keeps the draft on local models. */
  session(): SessionId | null;
  /** Report progress while the model drafts. */
  progress<R>(title: string, work: () => Promise<R>): Promise<R>;
}

export type HookDraftOutcome =
  | { readonly kind: "created"; readonly id: string | null; readonly file: string }
  | { readonly kind: "rejected"; readonly file: string }
  | { readonly kind: "cancelled" }
  | { readonly kind: "invalid"; readonly issues: readonly string[] }
  | { readonly kind: "failed"; readonly message: string };

export async function createHookFromDescription(ports: HookDraftPorts, t: T): Promise<HookDraftOutcome> {
  const description = (await ports.describe())?.trim();
  if (!description) return { kind: "cancelled" };
  const scope = await ports.pickScope();
  if (!scope) return { kind: "cancelled" };
  const session = ports.session();
  const result = await ports.progress(t("Drafting the hook…"), () => ports.call("draftHook", { body: { description, scope, ...(session ? { sessionId: session } : {}) } }));
  if (!result.ok) return { kind: "failed", message: result.error.message };
  const parsed = HookDraft.safeParse(result.value);
  if (!parsed.success) return { kind: "failed", message: parsed.error.message };
  const draft = parsed.data;
  if (draft.status === "invalid") return { kind: "invalid", issues: draft.issues };
  if (!(await ports.review(draft))) return { kind: "rejected", file: draft.file };
  const created = await ports.model.create({ scope: draft.scope, file: draft.fileName, hook: draft.hook });
  if (!created.ok) return { kind: "failed", message: created.error.message };
  const value = created.value;
  const id = typeof value === "object" && value !== null && "id" in value && typeof value.id === "string" ? value.id : null;
  return { kind: "created", id, file: draft.file };
}
