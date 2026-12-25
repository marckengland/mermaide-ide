import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { connectCore } from "../src/connect.ts";
import { TerminalModel } from "../src/terminal-model.ts";
import { verifyWindowsPrivatePath } from "../../storage/src/windows-privacy.ts";

it("cancels the running turn ahead of queued work and saves each export as a private document", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "md-terminal-")));
  const workspace = join(root, "workspace"), dataDir = join(root, "data"), home = join(root, "home");
  mkdirSync(workspace);
  mkdirSync(home);
  const provider = createServer((request, response) => {
    request.resume();
    if (request.method === "GET") return response.end('{"data":[{"id":"model"}]}');
    // Keep the turn in flight until Core cancels it.
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.flushHeaders();
  });
  let terminal: TerminalModel | undefined;
  try {
    await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
    const port = (provider.address() as import("node:net").AddressInfo).port;
    const models = join(root, "models.yaml");
    writeFileSync(models, `version: 1
providers:
  fixture: { sdk: openai-compatible, local: true, api: "http://127.0.0.1:${port}/v1" }
models:
  fixture/model: { contextWindow: 8192 }
roles:
  default: [fixture/model]
`);
    const env = { PATH: process.env.PATH, HOME: home, MERMAIDE_CONFIG_DIR: join(home, ".mermaide"), MERMAIDE_MODELS_FILE: models, MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", MERMAIDE_LOCAL_ONLY: "1" };
    const core = await connectCore({ workspace, dataDir, startIfMissing: true, launch: { executable: process.execPath, args: [fileURLToPath(new URL("../src/main.ts", import.meta.url))], env } });
    const model = new TerminalModel({ core, dataDir, reconnect: async () => { throw new Error("Unexpected disconnect"); } });
    terminal = model;
    const session = await core.client.call("createSession", { body: { model: "fixture/model" } });
    if (!session.ok) throw new Error(session.error.message);
    await model.open(session.value.id);
    const states = async () => {
      await model.refresh();
      return model.snapshot().turns.map(turn => turn.state);
    };
    await model.submit("first prompt");
    await expect.poll(states, { timeout: 10_000 }).toEqual(["calling_model"]);
    await model.submit("second prompt");
    await expect.poll(states).toEqual(["calling_model", "queued"]);
    expect(await model.cancel()).toBe(true);
    await expect.poll(states, { timeout: 10_000 }).toEqual(["interrupted", "calling_model"]);
    await model.cancel();
    await expect.poll(states).toEqual(["interrupted", "interrupted"]);
    expect(await model.cancel()).toBe(false);

    for (const format of ["markdown", "json"]) {
      await model.submit("/export " + format);
      const file = model.snapshot().output.slice("Exported session to ".length);
      expect(file.startsWith(join(dataDir, "exports", session.value.id + "-"))).toBe(true);
      expect(file.endsWith(format === "markdown" ? ".md" : ".json")).toBe(true);
      if (process.platform === "win32") expect(() => verifyWindowsPrivatePath(file, false)).not.toThrow();
      else expect(statSync(file).mode & 0o777).toBe(0o600);
      const content = readFileSync(file, "utf8");
      if (format === "markdown") expect(content).toMatch(/^# .*\n[\s\S]*## You\n\nfirst prompt/);
      else expect(JSON.parse(content)).toMatchObject({ format: "mermaide-session", session: { id: session.value.id }, turns: [{ prompt: "first prompt" }, { prompt: "second prompt" }] });
    }
  } finally {
    provider.close();
    provider.closeAllConnections();
    await terminal?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);
