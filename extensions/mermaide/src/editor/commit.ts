import { CommitMessageResult } from "@mermaide/protocol";
import type { CoreCall, CallResult } from "../chat/store.ts";

/** A generation only replaces the same input it started from; user edits always win. */
export class CommitMessageInput {
  readonly #pending = new WeakMap<object, number>();
  constructor(readonly call: CoreCall) {}
  async generate(options: { readonly repository: string; readonly input: { value: string } }): Promise<CallResult> {
    const { repository, input } = options; const before = input.value; const generation = (this.#pending.get(input) ?? 0) + 1; this.#pending.set(input, generation);
    try {
      const result = await this.call("generateCommitMessage", { body: { repository } });
      if (!result.ok) return result;
      const parsed = CommitMessageResult.safeParse(result.value);
      if (!parsed.success) throw new Error("The Core returned an invalid commit message.");
      if (this.#pending.get(input) !== generation || input.value !== before) throw new Error("The commit input changed. Your text was kept.");
      input.value = parsed.data.message;
      return { ok: true, value: parsed.data };
    } catch (error) { return { ok: false, error: { status: 409, code: "conflict", message: error instanceof Error ? error.message : "The commit message could not be generated." } }; }
  }
}
