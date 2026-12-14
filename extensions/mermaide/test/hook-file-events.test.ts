// Task 4.5: the extension forwards file saves, creations, and deletions to the Core's hooks
// (`POST /mermaide/v1/hooks/events`). Each request is checked against the route's own body schema
// and fed to a real HookService, as the route would.
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookEngine, HookService } from "@mermaide/hooks";
import { PostHookEventsRequest, type RouteId } from "@mermaide/protocol";
import { afterAll, describe, expect, it } from "vitest";
import { hookEventPath, HookFileEventForwarder } from "../src/hooks/file-events.ts";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-hook-events-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

function setup() {
  const seen: string[] = [];
  const engine = new HookEngine({
    items: () => [{ kind: "hook", id: "hook:all", scope: "workspace", source: { connector: "mermaide", path: join(ROOT, ".mermaide/hooks/all.json") }, data: { version: "v1", hooks: ["PostFileSave", "PostFileCreate", "PostFileDelete"].map((trigger) => ({ name: trigger, trigger, action: { type: "command", command: "true" } })) } }],
    workspace: ROOT,
    run: (input) => {
      const event = input.input;
      if (typeof event === "object" && event !== null && "hook_event_name" in event && "file_path" in event) seen.push(`${String(event.hook_event_name)} ${String(event.file_path)}`);
      return Promise.resolve({ kind: "exited", code: 0, stdout: "", stderr: "", sandboxed: false });
    },
    redact: (text) => text,
  });
  const hooks = new HookService({ engine, workspace: ROOT });
  const sent: { route: RouteId; body: PostHookEventsRequest }[] = [];
  const forwarder = new HookFileEventForwarder({
    root: ROOT,
    debounceMs: 5,
    call: (route, request) => {
      const body = PostHookEventsRequest.parse((request as { body: unknown }).body);
      sent.push({ route, body });
      return Promise.resolve({ ok: true, value: hooks.acceptFileEvents(body.events) });
    },
  });
  return { seen, sent, forwarder, hooks };
}

describe("HookFileEventForwarder", () => {
  it("batches saves, creations, and deletions with workspace-relative paths, once each, and the Core fires their hooks", async () => {
    const { seen, sent, forwarder, hooks } = setup();
    forwarder.saved(join(ROOT, "src/a.ts"));
    forwarder.saved(join(ROOT, "src/a.ts"));
    forwarder.created(join(ROOT, "docs/new.md"));
    forwarder.deleted(join(ROOT, "old.txt"));
    forwarder.saved("/elsewhere/b.ts");
    forwarder.created(join(ROOT, ".git/index.lock"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await forwarder.flush();
    expect(sent).toEqual([
      {
        route: "postHookEvents",
        body: {
          events: [
            { trigger: "PostFileSave", path: "src/a.ts" },
            { trigger: "PostFileCreate", path: "docs/new.md" },
            { trigger: "PostFileDelete", path: "old.txt" },
          ],
        },
      },
    ]);
    await hooks.idle();
    expect(seen.sort()).toEqual([`PostFileCreate ${join(ROOT, "docs/new.md")}`, `PostFileDelete ${join(ROOT, "old.txt")}`, `PostFileSave ${join(ROOT, "src/a.ts")}`]);
    forwarder.dispose();
  });

  it("logs, instead of throwing, when the Core refuses", async () => {
    const lines: string[] = [];
    const forwarder = new HookFileEventForwarder({ root: ROOT, debounceMs: 1, log: (line) => lines.push(line), call: () => Promise.resolve({ ok: false, error: { status: 503, code: "unavailable", message: "down" } }) });
    forwarder.saved(join(ROOT, "a.ts"));
    await forwarder.flush();
    expect(lines).toEqual(["file events weren't sent to the Core's hooks: down"]);
  });

  it("sends only workspace files outside .git", () => {
    expect(hookEventPath(ROOT, join(ROOT, "a/b.ts"))).toBe("a/b.ts");
    expect(hookEventPath(ROOT, ROOT)).toBeUndefined();
    expect(hookEventPath(ROOT, join(ROOT, "../x.ts"))).toBeUndefined();
    expect(hookEventPath(ROOT, join(ROOT, ".git/HEAD"))).toBeUndefined();
    expect(hookEventPath(ROOT, join(ROOT, ".github/ci.yml"))).toBe(".github/ci.yml");
  });
});
