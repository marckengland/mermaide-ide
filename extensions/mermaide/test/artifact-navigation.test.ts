import { expect, it } from "vitest";
import { artifactNavigation } from "../src/webviews/artifact-navigation.ts";
const sessionId = "ses_" + "a".repeat(26), artifact = "art_" + "b".repeat(32);
const data = { artifact: { id: artifact, sessionId, turnId: null, kind: "document", title: "Report", mediaType: "text/markdown", language: null, bytes: 4, sha256: "a".repeat(64), createdAt: "2026-11-05T00:00:00.000Z" }, content: "Safe" };
it("revalidates artifact ownership and refuses malformed native navigation", async () => {
  const opened: unknown[] = [], replies: unknown[] = [], calls: unknown[] = [];
  let value: unknown = data;
  const handle = artifactNavigation(async params => { calls.push(params); return { ok: true, value }; }, async content => { opened.push(content); });
  const port = { postMessage: async (reply: unknown) => { replies.push(reply); return true; } };
  const message = { type: "artifact.open", id: "r1", sessionId, artifact };
  expect(handle(port, message)).toBe(true); await expect.poll(() => opened.length).toBe(1);
  expect(calls).toEqual([{ id: sessionId, artifact }]);
  value = { ...data, artifact: { ...data.artifact, sessionId: "ses_" + "c".repeat(26) } };
  handle(port, message); handle(port, { ...message, path: "/foreign" });
  await expect.poll(() => replies.length).toBe(3); expect(opened).toHaveLength(1); expect(calls).toHaveLength(2);
});

it("rejects a delayed native preview after Core reset or source disposal", async () => {
  for (const reason of ["reset", "dispose"] as const) {
    let generation = 0, alive = true, finish!: (value: { ok: true; value: unknown }) => void;
    const opened: unknown[] = [], replies: unknown[] = [];
    const handle = artifactNavigation(() => new Promise(resolve => { finish = resolve; }), async value => { opened.push(value); }, { generation: () => generation, alive: () => alive });
    const port = { postMessage: async (reply: unknown) => { replies.push(reply); return true; } };
    handle(port, { type: "artifact.open", id: "pending", sessionId, artifact });
    if (reason === "reset") generation++; else alive = false;
    finish({ ok: true, value: data }); await new Promise(resolve => setImmediate(resolve));
    expect(opened).toHaveLength(0);
    expect(JSON.stringify(replies)).not.toContain("Safe");
    if (alive) expect(replies).toMatchObject([{ result: { ok: false, error: { code: "stale" } } }]);
    else expect(replies).toHaveLength(0);
  }
});
