// SPDX-License-Identifier: MIT
// Ported from: anomalyco/opencode@b471c2b4495747353af768fbf2e0790c9d820ce2 packages/opencode/src/acp/session.ts
// Copyright (c) 2025 opencode.
// Adapted: explicit Core IDs, workflow binding, pluggable private persistence; no Effect runtime.
// The full upstream MIT license is in core/licenses/sst-opencode.LICENSE.
import { SessionId } from "@mermaide/protocol";
import { z } from "zod";

export const Workflow = z.enum(["vibe", "plan", "spec", "bugfix"]);
export type Workflow = z.infer<typeof Workflow>;
export const SessionBinding = z.object({ id: SessionId, coreId: SessionId, cwd: z.string().min(1), mode: Workflow, boundMode: Workflow }).strict();
export type SessionBinding = z.infer<typeof SessionBinding>;
export interface SessionPersistence { read(id: string): SessionBinding | undefined; write(binding: SessionBinding): void; list?(): SessionBinding[] }

/** Keep ACP identity stable when a Core workflow creates its own phase session. */
export class MemorySessions {
  #sessions = new Map<string, SessionBinding>();
  private readonly persistence: SessionPersistence | undefined;
  constructor(persistence?: SessionPersistence) { this.persistence = persistence; }
  get(id: string): SessionBinding | undefined {
    const session = this.#sessions.get(id) ?? this.persistence?.read(id);
    if (!session) return;
    const parsed = SessionBinding.parse(session);
    this.#sessions.set(id, parsed);
    return { ...parsed };
  }
  list(): SessionBinding[] {
    const merged = new Map<string, SessionBinding>(this.persistence?.list?.().map((binding) => [binding.id, SessionBinding.parse(binding)]) ?? []);
    for (const [id, binding] of this.#sessions) merged.set(id, binding);
    return [...merged.values()].map((binding) => ({ ...binding }));
  }
  set(input: SessionBinding): SessionBinding {
    const session = SessionBinding.parse(input);
    this.persistence?.write(session);
    this.#sessions.set(session.id, session);
    return { ...session };
  }
}
