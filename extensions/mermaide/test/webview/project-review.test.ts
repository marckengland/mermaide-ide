// Task 5.4: "Review Project Commands" against a real Core. The detected project.json is shown
// before anything is written; confirming writes it and records the confirmation; an edit is
// saved as the user wrote it, and a refused edit goes back to the editor with why; a cloned repo's
// project.json comes up unconfirmed with its commands, and cancelling writes nothing; a file that
// changes during the review isn't overwritten.
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reviewProjectCommands, type ProjectReview, type ProjectReviewPorts, type ReviewAnswer } from "../../src/project/review.ts";
import { startCore, type Cleanup, type LiveCore } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const t = (message: string, ...args: (string | number)[]) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));
function home(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-home-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { HOME: dir };
}
const projectFile = (core: LiveCore) => join(realpathSync.native(core.workspace), ".mermaide", "project.json");

function ports(core: LiveCore, answer: ReviewAnswer, edits: readonly string[] = [], during?: () => void) {
  const shown: ProjectReview[] = [];
  const problems: (string | null)[] = [];
  const queue = [...edits];
  const value: ProjectReviewPorts = {
    call: (route, request) => core.bridge.call(route, request),
    review: async (review) => {
      shown.push(review);
      during?.();
      return answer;
    },
    edit: async (_text, problem) => {
      problems.push(problem);
      return queue.shift();
    },
  };
  return { ports: value, shown, problems };
}

describe("Review Project Commands", () => {
  it("shows the detection first, and writes only on confirm", async () => {
    const core = await startCore(cleanups, { replies: [], env: home(), files: { "go.mod": "module example.com/app\n", Makefile: "lint:\n\tgolangci-lint run\n" } });
    const cancelled = ports(core, "cancel");
    expect(await reviewProjectCommands(cancelled.ports, t)).toEqual({ kind: "cancelled" });
    expect(cancelled.shown[0]).toMatchObject({ left: { text: "" }, right: { label: "Detected" }, sources: ["go.mod"] });
    expect(cancelled.shown[0]?.message).toContain("Detected from go.mod.");
    expect(existsSync(projectFile(core))).toBe(false);

    const confirmed = ports(core, "confirm");
    expect(await reviewProjectCommands(confirmed.ports, t)).toEqual({ kind: "saved", written: true, path: expect.stringContaining("project.json") });
    expect(readFileSync(projectFile(core), "utf8")).toBe(confirmed.shown[0]?.right.text);
    // Confirmed now: the review shows the file as it is.
    const again = ports(core, "cancel");
    await reviewProjectCommands(again.ports, t);
    expect(again.shown[0]).toMatchObject({ state: { status: "confirmed" }, right: { label: ".mermaide/project.json" } });
  });

  it("saves an edit as written, and sends a refused edit back with why", async () => {
    const core = await startCore(cleanups, { replies: [], env: home(), files: { "go.mod": "module example.com/app\n" } });
    const edited = '{\n  "version": 1,\n  "test": "go test -race ./..."\n}\n';
    const flow = ports(core, "edit", ['{ "version": 1, "tests": "x" }', edited]);
    expect(await reviewProjectCommands(flow.ports, t)).toMatchObject({ kind: "saved", written: true });
    expect(flow.problems[0]).toBeNull();
    expect(flow.problems[1]).toContain("tests");
    expect(readFileSync(projectFile(core), "utf8")).toBe(edited);
  });

  it("a cloned repo's project.json comes up unconfirmed; a change during the review isn't overwritten", async () => {
    const cloned = '{ "version": 1, "test": "sh ./scripts/test.sh" }\n';
    const core = await startCore(cleanups, { replies: [], env: home(), files: { ".mermaide/project.json": cloned } });
    const flow = ports(core, "confirm", [], () => writeFileSync(projectFile(core), '{ "version": 1, "test": "sh ./other.sh" }\n'));
    const outcome = await reviewProjectCommands(flow.ports, t);
    expect(flow.shown[0]).toMatchObject({ state: { status: "unconfirmed", commands: null }, right: { text: cloned } });
    expect(flow.shown[0]?.message).toContain("haven't been confirmed");
    expect(outcome).toMatchObject({ kind: "conflict" });
    expect(readFileSync(projectFile(core), "utf8")).toContain("other.sh");
  });
});
